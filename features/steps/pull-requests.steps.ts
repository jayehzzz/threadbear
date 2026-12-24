import { Given, Then, When } from '@cucumber/cucumber';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ThreadbearWorld } from '../support/world.ts';
import { pane, section } from '../support/pane.ts';
import type { Dump } from '../support/driver.ts';

// A PR open as a dock panel (`prPanels` in the GPUI app's dump).
// Activity's rows as drawn (`activityRows`): a person's in full, a bot's
// entry or run folded to a line until opened; and each <details> showing
// (`folds`).
type ActivityRowDump = { author: string; bot: boolean; full: boolean; count?: number; summary?: string; open?: boolean; entries?: { summary: string; open: boolean }[]; code?: { place: string; resolved: boolean; lines: number; replies: string[] } | null; reactions?: { content: string; count: number; mine: boolean }[]; actions?: string[] };
// The reply box at the panel's foot (`reply`).
type ReplyDump = { open: boolean; text: string; mode: string; replyingTo?: string | null; replyingOn?: string | null; aside?: string[]; pictures: number; gaps: number; drafting: boolean; drafted: boolean; reads: string; holding: boolean; confirmGap: boolean; note?: string | null; picturesComing?: number };
type PrDump = { url: string; tab?: string | null; busy?: string | null; error?: string | null; pr: { title: string; state: string; status: string; checks: string; failed?: string | null; files: string[]; filesLater?: boolean; activity: string[]; activityRows?: ActivityRowDump[]; reply?: ReplyDump; sort?: string; newLine?: string | null; folds?: { summary: string; open: boolean }[]; diffHighlights?: { syntaxLines: number; wordDiffLines: number } } | string };
type PrPanelEntry = { id: string; url: string; title?: string | null; tip?: string | null; showing: boolean; floating: boolean; perThread: boolean; pr: PrDump; autoFix?: { on: boolean; pending: boolean; default?: boolean | null } | null };
const prPanels = (d: Dump): PrPanelEntry[] => ((d as unknown as { prPanels?: PrPanelEntry[] }).prPanels ?? []);
const pr = (d: Dump): PrDump | undefined => prPanels(d).find((p) => p.showing)?.pr;
const loaded = (d: Dump) => {
  const p = pr(d)?.pr;
  return typeof p === 'object' ? p : undefined;
};

// Followed as a click on it in a reply would be (both apps' `link`).
When('I follow the PR link {string} in the thread', async function (this: ThreadbearWorld, url: string) {
  const row = await this.until('a reply from the agent', (d) => [...d.transcript.rows].reverse().find((r) => r.kind === 'assistant'));
  await this.app.do({ cmd: 'link', row: row.id, url });
});

Then('the pane shows the PR {string}', async function (this: ThreadbearWorld, title: string) {
  await this.until(`the PR "${title}" in the pane`, (d) => loaded(d)?.title === title);
});

Then("the PR's status reads {string}", async function (this: ThreadbearWorld, words: string) {
  await this.until(`the PR's status "${words}"`, (d) => loaded(d)?.status === words);
});

Then("the PR's checks read {string} with {string}", async function (this: ThreadbearWorld, words: string, failed: string) {
  await this.until(`the PR's checks "${words}"`, (d) => loaded(d)?.checks === words && loaded(d)?.failed === failed);
});

Then("the PR's activity includes {string}", async function (this: ThreadbearWorld, words: string) {
  await this.until(`"${words}" in the PR's activity`, (d) => Boolean(loaded(d)?.activity.some((a) => a.includes(words))));
});

const activityRows = (d: Dump, author: string) => (loaded(d)?.activityRows ?? []).filter((r) => r.author === author);

Then("the PR's activity has {string} folded to {string}", async function (this: ThreadbearWorld, author: string, summary: string) {
  await this.until(`${author}'s entry folded to "${summary}"`, (d) => activityRows(d, author).some((r) => r.bot && !r.full && r.open === false && r.count === 1 && r.summary === summary));
});

Then("the PR's activity has {string} open", async function (this: ThreadbearWorld, author: string) {
  await this.until(`${author}'s entry open`, (d) => activityRows(d, author).some((r) => r.bot && r.open === true));
});

Then("the PR's activity folds {int} entries by {string} into one row", async function (this: ThreadbearWorld, count: number, author: string) {
  await this.until(`${count} of ${author}'s entries in one row`, (d) => activityRows(d, author).some((r) => r.bot && r.count === count && r.open === false));
});

Then("the PR's activity shows the {int} entries by {string} a line each", async function (this: ThreadbearWorld, count: number, author: string) {
  await this.until(`${author}'s run open, a line each`, (d) => activityRows(d, author).some((r) => r.count === count && r.open === true && r.entries?.length === count && r.entries.every((e) => !e.open && e.summary.length > 0)));
});

Then("the PR's activity has {string} in full", async function (this: ThreadbearWorld, author: string) {
  await this.until(`${author}'s comment in full`, (d) => activityRows(d, author).some((r) => !r.bot && r.full));
});

Then("the PR's {string} is {word}", async function (this: ThreadbearWorld, summary: string, state: string) {
  await this.until(`"${summary}" ${state}`, (d) => (loaded(d)?.folds ?? []).some((f) => f.summary === summary && f.open === (state === 'open')));
});

When('I press {string} in the PR tab', async function (this: ThreadbearWorld, tab: string) {
  await this.until('the PR read', (d) => Boolean(loaded(d)));
  await this.app.do({ cmd: 'click', tip: tab });
});

Then('the PR tab is on {string}', async function (this: ThreadbearWorld, tab: string) {
  await this.until(`the PR tab on ${tab}`, (d) => pr(d)?.tab === tab);
});

Then('the PR lists the file {string}', async function (this: ThreadbearWorld, path: string) {
  await this.until(`"${path}" in the PR`, (d) => Boolean(loaded(d)?.files.includes(path)));
});

Then('the PR diff has syntax and word-diff highlights', async function (this: ThreadbearWorld) {
  await this.until('syntax and word-diff highlights in the PR diff', (d) => {
    const h = loaded(d)?.diffHighlights;
    return Boolean(h && h.syntaxLines >= 4 && h.wordDiffLines >= 2);
  });
});

When("I press the PR's button {string}", async function (this: ThreadbearWorld, tip: string) {
  await this.until('the PR read', (d) => Boolean(loaded(d)));
  await this.app.do({ cmd: 'click', tip });
});

// The tab's Auto-fix button (`autoFix` beside the PR in the dump; none when
// the thread's Highlights has no row for the PR).
const autoFix = (d: Dump) => prPanels(d).find((p) => p.showing)?.autoFix;

Then("the PR's auto-fix is {word}", async function (this: ThreadbearWorld, state: string) {
  await this.until(`the PR's auto-fix ${state}`, (d) => {
    const a = autoFix(d);
    return Boolean(loaded(d) && a && !a.pending && a.on === (state === 'on'));
  });
});

// The button's menu (`pr-auto-fix`): an item of it chosen, the Default's too.
When("I choose {string} from the PR's Auto-fix menu", async function (this: ThreadbearWorld, item: string) {
  await this.until('the PR with its Auto-fix button', (d) => Boolean(loaded(d) && autoFix(d)));
  await this.app.do({ cmd: 'pr-auto-fix', click: item });
});

Then("the PR's auto-fix default is {word}", async function (this: ThreadbearWorld, state: string) {
  await this.until(`the PR's auto-fix default ${state}`, (d) => autoFix(d)?.default === (state === 'on'));
});

Then('the PR has no auto-fix button', async function (this: ThreadbearWorld) {
  await this.until('the PR read', (d) => Boolean(loaded(d)));
  // Long enough for Highlights to have come, had a row been on its way.
  await new Promise((done) => setTimeout(done, 1000));
  const d = await this.app.dump();
  if (autoFix(d)) throw new Error("the PR's tab has an auto-fix button though Highlights has no row for it");
});

Then("the PR's row in Highlights has its wand on", async function (this: ThreadbearWorld) {
  await this.until('the PR row watched in Highlights', (d) => Boolean(section(d, 'Pull requests')?.rows.some((r) => (r as unknown as { watched?: boolean }).watched)));
});

Then("the PR's button {string} is busy", async function (this: ThreadbearWorld, key: string) {
  await this.until(`${key} spinning`, (d) => pr(d)?.busy === key);
});

// A PR link in a reply has a mark before it in its state's colour; the
// dump has each as "<url>: <state>" (`prMarks`).
type MarkedRow = { kind: string; id: string; prMarks?: string[]; prsRead?: string[] };
async function streamPrReply(world: ThreadbearWorld, url: string, hold: boolean) {
  const d = await world.app.dump();
  await world.app.do({ cmd: 'mock', method: 'stream', params: { threadId: d.selection?.id, text: `It's [#72](${url}) for now.`, hz: 60, hold } });
  await world.until('the reply with its PR link', (dump) => [...dump.transcript.rows].reverse().some((r) => (r as unknown as MarkedRow).prMarks?.some((m) => m.startsWith(`${url}:`))));
}

When('a reply linking the PR {string} streams in', async function (this: ThreadbearWorld, url: string) {
  await streamPrReply(this, url, false);
});

// The mock's `hold`: the reply's in, and its turn keeps working, so nothing
// reads its PRs ahead until something else does (a rest, the thread showing).
When('a reply linking the PR {string} streams in, its turn still going', async function (this: ThreadbearWorld, url: string) {
  await streamPrReply(this, url, true);
});

Then('the mark before the PR {string} says {string}', async function (this: ThreadbearWorld, url: string, state: string) {
  await this.until(`the mark "${url}: ${state}"`, (d) => [...d.transcript.rows].some((r) => (r as unknown as MarkedRow).prMarks?.includes(`${url}: ${state}`)));
});

Then('the thread has {int} PR pill(s) named {string}', async function (this: ThreadbearWorld, count: number, name: string) {
  await this.until(`${count} PR pills named "${name}"`, async () => {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
    return labels.filter((item) => item.label === name).length === count;
  });
});

When('I click the PR pill {string}', async function (this: ThreadbearWorld, label: string) {
  await this.app.do({ cmd: 'click', tip: label });
});

When('I drag the PR pill {string} into the composer', async function (this: ThreadbearWorld, label: string) {
  await this.app.do({ cmd: 'file-drag', label, onto: 'box' });
});

// Resting the pointer on a link (both apps' `peek`) reads a PR link's PR
// ahead of the click; the dump has each one read or being read in the
// reply's `prsRead`.
When("I rest the pointer on the reply's link {string}", async function (this: ThreadbearWorld, words: string) {
  const row = await this.until('a reply from the agent', (d) => [...d.transcript.rows].reverse().find((r) => r.kind === 'assistant'));
  await this.app.do({ cmd: 'peek', row: row.id, words });
});

Then('the PR {string} is being read', async function (this: ThreadbearWorld, url: string) {
  await this.until(`"${url}" read ahead`, (d) => [...d.transcript.rows].some((r) => (r as unknown as MarkedRow).prsRead?.includes(url)));
});

Then("the PR {string} isn't read yet", async function (this: ThreadbearWorld, url: string) {
  // Long enough for a read started by the reply ending to show.
  await new Promise((done) => setTimeout(done, 1000));
  const d = await this.app.dump();
  const read = [...d.transcript.rows].some((r) => (r as unknown as MarkedRow).prsRead?.includes(url));
  if (read) throw new Error(`"${url}" was read before anything asked for it`);
});

// The mock's PR files come 3 s after the rest (@slow-pr-files).
Then("the PR's changes are still being read", async function (this: ThreadbearWorld) {
  await this.until('the PR read without its files', (d) => loaded(d)?.filesLater === true && loaded(d)?.files.length === 0);
});

Then('the PR {string} is open as a normal panel beside Highlights', async function (this: ThreadbearWorld, url: string) {
  await this.until(`the PR panel for "${url}" beside Highlights`, (d) => {
    const entry = prPanels(d).find((p) => p.url === url);
    const highlightsPreview = pane(d)?.previewKind;
    return Boolean(entry?.showing && entry.perThread && highlightsPreview !== 'pr' && (d.dock ?? '').includes(`pr:${url}`));
  });
});

Then('no PR panel is open', async function (this: ThreadbearWorld) {
  await this.until('no PR panels in the dock', (d) => prPanels(d).length === 0);
});

When('I move the PR panel {string} to the bottom of the window', async function (this: ThreadbearWorld, url: string) {
  await this.app.do({ cmd: 'dock-move', panel: `threadbear.pr:${url}`, edge: 'bottom' });
});

Then('the PR panel {string} stays open across threads', async function (this: ThreadbearWorld, url: string) {
  await this.until(`the moved PR panel "${url}" still showing`, (d) => {
    const entry = prPanels(d).find((p) => p.url === url);
    return Boolean(entry?.showing && !entry.perThread);
  });
});

Then('the open menu offers {string}', async function (this: ThreadbearWorld, item: string) {
  await this.until(`open menu offering "${item}"`, async () => {
    const raw = await this.app.do({ cmd: 'context-menus' });
    const menus = JSON.parse(raw.replace(/^ok\s*/, '')) as string[][];
    return menus.some((items) => items.includes(item));
  });
});

const reply = (d: Dump) => loaded(d)?.reply;
const prReply = async (world: ThreadbearWorld, what: Record<string, unknown>) => {
  await world.until('the PR read', (d) => Boolean(reply(d)));
  await world.app.do({ cmd: 'pr-reply', ...what });
};

Then("the PR's reply box is folded", async function (this: ThreadbearWorld) {
  await this.until('the reply box on one line', (d) => reply(d)?.open === false);
});

Then("the PR's reply box is open, replying to {string}", async function (this: ThreadbearWorld, author: string) {
  await this.until(`the reply box open for ${author}`, (d) => reply(d)?.open === true && reply(d)?.replyingTo === author);
});

Then("the PR's reply box has {string}", async function (this: ThreadbearWorld, words: string) {
  await this.until(`"${words}" in the reply box`, (d) => Boolean(reply(d)?.text.includes(words)));
});

Then("the PR's reply box has {int} gap(s) to fill in", async function (this: ThreadbearWorld, n: number) {
  await this.until(`${n} gaps in the reply box`, (d) => reply(d)?.gaps === n && reply(d)?.drafting === false);
});

Then("the PR's reply box asks about the gap", async function (this: ThreadbearWorld) {
  await this.until('the reply box asking about the gap', (d) => reply(d)?.confirmGap === true && reply(d)?.holding === false);
});

Then("the PR's comment waits with Undo", async function (this: ThreadbearWorld) {
  await this.until('the comment held', (d) => reply(d)?.holding === true && reply(d)?.text === '');
});

Then('the PR shows the error {string}', async function (this: ThreadbearWorld, words: string) {
  await this.until(`the error "${words}"`, (d) => Boolean(pr(d)?.error?.includes(words)));
});

Then("the PR's activity doesn't include {string}", async function (this: ThreadbearWorld, words: string) {
  await this.until(`no "${words}" in the PR's activity`, (d) => Boolean(loaded(d) && !loaded(d)?.activity.some((a) => a.includes(words))));
});

When("I type {string} in the PR's reply box", async function (this: ThreadbearWorld, words: string) {
  await prReply(this, { do: 'type', text: words });
});

When('I comment on the PR', async function (this: ThreadbearWorld) {
  await prReply(this, { do: 'comment' });
});

When('I undo the PR comment', async function (this: ThreadbearWorld) {
  await prReply(this, { do: 'undo' });
});

When('I draft a reply on the PR', async function (this: ThreadbearWorld) {
  await prReply(this, { do: 'draft' });
});

When('I undo the PR draft', async function (this: ThreadbearWorld) {
  await prReply(this, { do: 'undo-draft' });
});

When('I quote the PR comment by {string}', async function (this: ThreadbearWorld, author: string) {
  await prReply(this, { do: 'quote', author });
});

When('I react to the PR comment by {string} with {string}', async function (this: ThreadbearWorld, author: string, content: string) {
  await prReply(this, { do: 'react', author, content });
});

Then('the PR comment by {string} has my {string}', async function (this: ThreadbearWorld, author: string, content: string) {
  await this.until(`my ${content} on ${author}'s comment`, (d) => activityRows(d, author).some((r) => r.reactions?.some((x) => x.content === content && x.mine)));
});

When('I edit the PR comment by {string} to {string}', async function (this: ThreadbearWorld, author: string, words: string) {
  await prReply(this, { do: 'edit', author, text: words });
});

When("I choose {string} from the PR's open menu", async function (this: ThreadbearWorld, title: string) {
  await this.until(`"${title}" in the open menu`, async () => {
    const menus = JSON.parse((await this.app.do({ cmd: 'context-menus' })).replace(/^ok\s*/, '')) as string[][];
    return menus.some((items) => items.includes(title));
  });
  await this.app.do({ cmd: 'click', title });
});

Then("the PR's activity starts with {string}", async function (this: ThreadbearWorld, author: string) {
  await this.until(`${author} first in the PR's activity`, (d) => loaded(d)?.activityRows?.[0]?.author === author);
});

// Comments on lines of code: a row with `code`.
const onCode = (d: Dump, author: string) => activityRows(d, author).filter((r) => r.code);

Then("the PR's activity has {string} on {string} with {int} lines of code and {int} reply/replies", async function (this: ThreadbearWorld, author: string, place: string, lines: number, replies: number) {
  await this.until(`${author}'s comment on ${place}`, (d) => onCode(d, author).some((r) => r.full && r.code?.place === place && r.code.lines === lines && r.code.replies.length === replies));
});

Then("the PR's reply box is going on {string}", async function (this: ThreadbearWorld, place: string) {
  await this.until(`the reply box going on ${place}`, (d) => reply(d)?.replyingOn === place);
});

Then('the PR comment on code by {string} is {word}', async function (this: ThreadbearWorld, author: string, state: string) {
  const resolved = state === 'resolved';
  await this.until(`${author}'s comment on code ${state}`, (d) => onCode(d, author).some((r) => r.code?.resolved === resolved && r.full === !resolved));
});

When("I open the PR's folded comment on code by {string}", async function (this: ThreadbearWorld, author: string) {
  await this.app.do({ cmd: 'click', tip: `Show ${author}'s comment on code` });
  await this.until(`${author}'s comment on code open`, (d) => onCode(d, author).some((r) => r.open === true));
});

Then("the PR's reply box is going on the PR", async function (this: ThreadbearWorld) {
  await this.until('the reply box going on the PR', (d) => { const r = reply(d); return Boolean(r && !r.replyingOn); });
});

Then("the PR's reply box keeps {string} to one side", async function (this: ThreadbearWorld, words: string) {
  await this.until(`"${words}" kept to one side`, (d) => { const aside = reply(d)?.aside; return aside?.length === 1 && aside[0] === words; });
});

Then("the PR's activity shows {int} rows", async function (this: ThreadbearWorld, n: number) {
  await this.until(`${n} rows of activity`, (d) => loaded(d)?.activityRows?.length === n);
});

// Dropped, pasted or picked: all three come to this.
const samplePicture = fileURLToPath(new URL('../support/sample.png', import.meta.url));
When("I add a picture to the PR's reply box", async function (this: ThreadbearWorld) {
  await prReply(this, { do: 'attach', path: samplePicture });
});

Then("the PR's reply box has {int} picture(s)", async function (this: ThreadbearWorld, n: number) {
  await this.until(`${n} pictures in the reply box`, (d) => reply(d)?.pictures === n && reply(d)?.picturesComing === 0);
});

Then("the PR's reply box says {string}", async function (this: ThreadbearWorld, words: string) {
  await this.until(`the reply box saying "${words}"`, (d) => Boolean(reply(d)?.note?.includes(words)));
});

// Unsent comments and last looks (desktop-pr-replies.json), kept a moment
// after the last key.
const repliesFile = async (world: ThreadbearWorld) => path.join((await world.app.do({ cmd: 'data-dir' })).replace(/^.*?ok /, '').trim(), 'desktop-pr-replies.json');

Then("the PR's unsent comment {string} is kept", async function (this: ThreadbearWorld, words: string) {
  const file = await repliesFile(this);
  await this.until(`"${words}" in the kept replies`, () => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(words));
});

Given('I last looked at the PR {string} {int} minutes ago', async function (this: ThreadbearWorld, url: string, minutes: number) {
  fs.writeFileSync(await repliesFile(this), JSON.stringify({ seen: { [url]: Date.now() - minutes * 60_000 } }));
});

Then("the PR's new line is above {string}", async function (this: ThreadbearWorld, author: string) {
  await this.until(`"New since you last looked" above ${author}`, (d) => loaded(d)?.newLine === author);
});

Given('my comment {string} on {string} was on its way {int} minutes ago', async function (this: ThreadbearWorld, text: string, url: string, minutes: number) {
  fs.writeFileSync(await repliesFile(this), JSON.stringify({ drafts: { [url]: { text, going: { text, at: Date.now() - minutes * 60_000 } } } }));
});

Then("the PR's reply box is empty", async function (this: ThreadbearWorld) {
  await this.until('the reply box empty', (d) => reply(d)?.text === '');
});
