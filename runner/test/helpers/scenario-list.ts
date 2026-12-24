// The scenarios: threads that each show something a person sees (a card,
// its notes, follow-ups, pictures in a message), played the same way by the
// unit tests (scenarios.test.ts, which compare this runner, another Mac and
// the phone in memory) and by the parity run (scripts/parity-seed.ts, which
// writes them into a real throwaway backend for the screenshots). Add one
// when a change alters what a thread shows.
import fs from 'node:fs';
import path from 'node:path';
import type { Play } from './routes.ts';
import type { LooseEnd } from '../../src/protocol.ts';
import { makePng } from './png.ts';
import { tmpDir } from './tmp.ts';

// shows: words each surface must show for it, which the parity run checks
// on the website and the Mac app as well as taking their pictures.
export type Scenario = { name: string; play: (p: Play) => void; shows: string[] };

export const OPEN_PR: LooseEnd = {
  kind: 'unmerged',
  text: "PR #59 in components-submissions-directory isn't merged",
  url: 'https://github.com/alex/components-submissions-directory/pull/59',
  label: 'components-submissions-directory #59',
  after: "isn't merged",
};

// As long as the longest real ones, end and all.
export const LONG_FOLLOW_UP =
  'Change Threadbear so that when an email reply wakes a sleeping Codex thread, Claude takes the thread over, reads the email and starts work without waiting for me. It must still ask me before sending anything. Show me how it would look first, and have another lab try to break it.';

export const SCENARIOS: Scenario[] = [
  {
    // Each folds to one line until tapped: the schedule's name or the
    // sending thread, then what the check found or the first sentence.
    name: "a schedule's check and another thread's note fold to a line",
    shows: ['Email doorbell', 'The live runner now has the doorbell.', 'Email inbox', 'Nothing here blocks you.'],
    play: (p) => {
      p.say('Watching the doorbell.');
      p.endTurn({ needs: 'nothing' });
      p.fromSchedule('[Scheduled: "Email doorbell", Every 5 minutes]\n\nCheck the doorbell is live. Then tell the inbox thread.\n\nIts check found this:\n\n```\nThe live runner now has the doorbell.\n```', 'doorbell');
      p.say('The doorbell is live, and the inbox thread knows.');
      p.endTurn({ needs: 'nothing' });
      p.send('[Sent by the agent in the thread "Email inbox" (a5be0d95)]\n\nNothing here blocks you. Two things from this side, as input:\n\n1. One field on the turn.\n2. A sandbox for outside events.');
      p.say('Noted, nothing to change.');
      p.endTurn({ needs: 'nothing' });
    },
  },
  {
    name: 'a phone message goes before an old pile of reminders',
    shows: ['Park the work now.', 'The work is parked.', 'Latest check-in'],
    play: (p) => {
      p.queuedReminder('Old check-in', 'check-in');
      p.queuedReminder('Latest check-in', 'check-in');
      p.sendFromPhone('Park the work now.');
      p.say('The work is parked.');
      p.endTurn({ needs: 'nothing' }, true);
      p.say('The latest check-in sees that the work is parked.');
      p.endTurn({ needs: 'nothing' });
    },
  },
  {
    name: 'a Notion board card mentioned beside a draft picture',
    shows: ['Please check', 'Pick the share button colour'],
    play: (p) => {
      p.say('Ready for the card.');
      p.endTurn({ needs: 'nothing' });
      const dir = tmpDir('tb-board-mention-');
      const file = path.join(dir, 'draft.png');
      fs.writeFileSync(file, makePng(4, 4));
      p.send('Please check [Picture 1] [Pick the share button colour](https://www.notion.so/1a2b3c4d5e6f40718293a4b5c6d7e8f9) ', [{ path: file, mediaType: 'image/png' }]);
      p.say('I will read Pick the share button colour and compare the picture.');
      p.endTurn({ needs: 'nothing' });
    },
  },
  {
    name: 'a message saved after Stop before the model started',
    shows: ['Please fix the spot in this picture.', 'Your stopped message and pictures are saved for your next message.', 'Continuing on another model.', 'I can fix the spot.'],
    play: (p) => {
      p.say('Ready.');
      p.endTurn({ needs: 'nothing' });
      p.send('Please fix the spot in this picture.');
      p.earlyStop();
      p.send('Continuing on another model.');
      p.say('I can fix the spot.');
      p.endTurn({ needs: 'nothing' });
    },
  },
  {
    // Why a turn failed stays on its runner (relay.ts), so the other apps
    // show only that it failed, as in 'a turn that failed'.
    name: 'a message typed into a turn the agent stopped responding in is saved',
    shows: ['Run the build.', 'Also check the logs.', 'Your stopped message and pictures are saved for your next message.', 'The last turn failed'],
    play: (p) => {
      p.say('Ready.');
      p.endTurn({ needs: 'nothing' });
      p.send('Run the build.');
      p.send('Also check the logs.');
      p.stalled('OpenCode stopped responding (20 minutes with no update), so the session was stopped. Send a message to continue.');
    },
  },
  {
    name: 'a turn stopped by a runner update',
    shows: ['Use the canvas.', 'I saved your choice.'],
    play: async (p) => {
      p.endTurn({ needs: 'nothing' });
      p.send('Use the canvas.');
      p.say('I saved your choice.');
      await p.stopForHandover();
    },
  },
  {
    name: 'a new question asked while a prior decision is still open',
    shows: ['Which venue should I book?', 'What time works?', 'Town hall', 'Ten'],
    play: (p) => {
      const venue = { question: 'Which venue should I book?', options: [{ label: 'Town hall' }, { label: 'Not now' }] };
      p.say('I can book the town hall.');
      p.endTurn({ needs: 'you', asks: [venue] });
      p.send('What about the time?');
      p.say('Ten is available.');
      p.endTurn({ needs: 'you', asks: [
        { question: 'What time works?', options: [{ label: 'Ten' }, { label: 'Not now' }] },
        venue,
      ] });
    },
  },
  {
    name: 'a message sent from the phone app',
    shows: ['The photo can wait until tomorrow.'],
    play: (p) => {
      p.say('I will check the photo.');
      p.endTurn({ needs: 'nothing' });
      p.sendFromPhone('The photo can wait until tomorrow.');
      p.say('All right, I will leave it for tomorrow.');
      p.endTurn({ needs: 'nothing' });
    },
  },
  {
    // bruce's Claude login was signed out (canary, 13 Nov): its turns
    // failed there, and this Mac showed each as an empty reply.
    name: 'a turn that failed',
    shows: ['The last turn failed'],
    play: (p) => {
      p.fail('Failed to authenticate: OAuth session expired and could not be refreshed');
    },
  },
  {
    // A Pixel thread ran out on one login and carried on on another, and
    // on the Mac it showed the limit's words and then a reply, with
    // nothing to say it had changed login (13 Nov). The note isn't in
    // `shows`: the website and the phone leave it out.
    name: 'a thread that moved to another login',
    shows: ['Half way there.'],
    play: (p) => {
      p.say('Half way there.');
      p.endTurn({ needs: 'nothing' });
      p.loginMoved();
    },
  },
  {
    // Its folder was deleted, and it carried on in the default folder by
    // itself: every surface says so (Yukihiro Shinoda's fork, 29 Nov 2026).
    name: 'a thread whose folder was deleted',
    shows: ['Ready.', 'Moved to the default folder'],
    play: (p) => {
      p.say('Ready.');
      p.endTurn({ needs: 'nothing' });
      p.folderDeleted();
    },
  },
  {
    name: 'a decision card, with what each answer does and a pick',
    shows: ['Same thread or new?', 'One thread that moves', 'The old one is archived'],
    play: (p) => {
      p.say('Two ways to go.');
      p.endTurn({ needs: 'you', asks: [{ question: 'Same thread or new?', options: [{ label: 'Same', does: 'One thread that moves' }, { label: 'New', does: 'The old one is archived' }], suggested: 1 }] });
    },
  },
  {
    name: 'a rule the agent proposed, as an Add or Skip ask the runner wrote after its own',
    shows: ['I proposed it as a rule.', 'Land it now?', 'Add this rule to your global rules: "- Always run the linter before landing."', 'Skip'],
    play: (p) => {
      p.proposeRule('- Always run the linter before landing.');
      p.say('I proposed it as a rule.');
      p.endTurn({ needs: 'you', asks: [{ question: 'Land it now?', options: [{ label: 'Land' }, { label: 'Wait' }] }] });
    },
  },
  {
    name: 'a rule the agent proposed in place of an old one, as a Replace or Skip ask with the change in parts',
    shows: ['I proposed the new Slack rule.', 'Replace this rule in your global rules: "- Run slack-read for Slack." with: "- For Slack, use the connector first."', 'Replace', 'Skip'],
    play: (p) => {
      p.proposeRule('- For Slack, use the connector first.', ['- Run slack-read for Slack.']);
      p.say('I proposed the new Slack rule.');
      p.endTurn({ needs: 'nothing' });
    },
  },
  {
    name: 'two asks, one with a link to look at',
    shows: ['Deploy the fix?', 'See the diff', 'Plug in the phone and say when.'],
    play: (p) => {
      p.say('Two things.');
      p.endTurn({ needs: 'you', asks: [
        { question: 'Deploy the fix?', options: [{ label: 'Deploy' }, { label: 'Wait' }], links: [{ title: 'See the diff', url: 'https://github.com/mikecann/threadbear/pull/1' }] },
        { question: 'Plug in the phone and say when.' },
      ] });
    },
  },
  {
    // 21 Nov 2026: the review link was dropped on the way to the phone, so a
    // pick between three mocks showed there as a bare question.
    name: 'a pick between mockups, linking their review',
    shows: ['Which way should a waiting thread show its fix?', 'Open the three mocks'],
    play: (p) => {
      p.say('Three mocks are up.');
      p.endTurn({ needs: 'you', asks: [{ question: 'Which way should a waiting thread show its fix?', links: [{ title: 'Open the three mocks', url: 'review:0a7d18e2-5c14-45d3-ae06-5e1e13aa47d5' }] }] });
    },
  },
  {
    name: 'a done card with follow-ups',
    shows: ['Landed it.', 'Make the phone show Stop on a running thread', 'Check the website draws the new card'],
    play: (p) => {
      p.say('Landed it.');
      p.endTurn({ needs: 'nothing', next: ['Make the phone show Stop on a running thread', 'Check the website draws the new card'] });
    },
  },
  {
    // 22 Dec 2026: rows were cut at 120 characters, on the card and in the
    // message ticking one sends.
    name: 'a done card with a long follow-up',
    shows: ['Found why it never woke.', 'have another lab try to break it.'],
    play: (p) => {
      p.say('Found why it never woke.');
      p.endTurn({ needs: 'nothing', next: [LONG_FOLLOW_UP] });
    },
  },
  {
    // The row's ⋯ menu's "Start it in a new thread" (21 Dec 2026): the card
    // stays as it was, and a note says a thread was started from it.
    name: 'a done card whose follow-up was started in a new thread',
    shows: ['Fixed the jump.', 'Ship the iPhone build with the fix', 'Started a new thread', 'Started in a new thread'],
    play: async (p) => {
      p.say('Fixed the jump.');
      p.endTurn({ needs: 'nothing', next: ['Ship the iPhone build with the fix', 'Look at the website too'] });
      await p.carryOn(0, 'Ship the iPhone build with the fix');
    },
  },
  {
    name: 'a done card with pick-one follow-ups and a recommendation',
    shows: ['Ready for the next move.', 'Ship the quick fix now', 'Refactor the store first'],
    play: (p) => {
      p.say('Ready for the next move.');
      p.endTurn({ needs: 'nothing', next: ['Ship the quick fix now', 'Refactor the store first'], nextPick: 'one', nextSuggested: 0 });
    },
  },
  {
    // The done card's loose ends (experiment looseEnds): a check-in it
    // booked, under "Coming back" with its time (API 73 for the phone).
    name: 'a done card with a check-in booked',
    shows: ['Checked it in.', 'Coming back', 'Look at how the experiment went'],
    play: (p) => {
      p.looseEnds({ title: 'Look at how the experiment went', at: '2026-11-15T01:30:00.000Z' });
      p.say('Checked it in.');
      p.endTurn({ needs: 'nothing' });
    },
  },
  {
    // Watching its own upload (22 Dec 2026): it's under Running and says so,
    // on the Mac's card in place of Done, and on the phone's and website's working line.
    name: 'a thread waiting on its own upload',
    shows: ['Uploading it now.', 'Waiting for the YouTube upload'],
    play: (p) => {
      p.looseEnds({ title: 'Upload finished', at: '2099-11-15T01:30:00.000Z', waitingFor: 'the YouTube upload' });
      p.say('Uploading it now.');
      p.endTurn({ needs: 'nothing' });
    },
  },
  {
    // An open PR it pushed (17 Dec 2026): the Mac draws its label as a chip
    // opening its url, then its after; the phone, the website and another
    // Mac show its text, as Convex keeps only that.
    name: 'a done card with an open PR to merge',
    shows: ['Opened the PR.', 'Still open', 'components-submissions-directory', "isn't merged"],
    play: (p) => {
      p.openPr(OPEN_PR);
      p.say('Opened the PR.');
      p.endTurn({ needs: 'nothing' });
    },
  },
  {
    // Review by another lab (runner/lab-review.ts): the turn that answered
    // the reviewer's findings carries the ledger to its done card.
    name: "a done card with another lab's review findings and what was done about each",
    // All surfaces initially fold the findings behind this heading. The route
    // scenario test checks that the full ledger survives for expansion.
    shows: ['Fixed the refresh bug.', 'Reviewed by Codex: all answered'],
    play: (p) => {
      p.reviewed({
        reviewer: 'Codex (codex-1)', independent: true, rounds: 1, threadId: 'review-1', passed: false,
        findings: [
          { id: 1, round: 1, severity: 'high', claim: 'Drops the session on refresh.', where: 'src/app.ts:3' },
          { id: 2, round: 1, severity: 'low', claim: 'Logs the token.' },
        ],
      });
      p.say('Fixed the refresh bug.');
      p.endTurn({ needs: 'nothing', findings: [{ id: 1, outcome: 'fixed' }, { id: 2, outcome: 'disputed', note: 'It logs a hash.' }] });
    },
  },
  {
    name: 'a review that finished without a verdict',
    shows: ['The reviewer gave no verdict.', 'Not reviewed · No verdict received'],
    play: (p) => {
      p.reviewed({ reviewer: 'Codex', independent: true, rounds: 1, threadId: 'review-1', passed: false, unstructured: true, findings: [] });
      p.say('The reviewer gave no verdict.');
      p.endTurn({ needs: 'nothing' });
    },
  },
  {
    // Plan first: the plan in full goes to the phone as a plan row (API 72).
    name: 'a Plan first plan',
    shows: ['Bots and webhook triggers', 'Add a bots table'],
    play: (p) => {
      p.proposePlan('# Bots and webhook triggers\n\n1. Add a bots table\n2. Call the webhook on each new message');
      p.say('The plan is ready for you.');
      p.endTurn({ needs: 'you' });
    },
  },
  {
    // Go ahead pressed on that runner: another Mac's card says so too, from
    // the plan's row (planDecision, API 76), not a guess from what follows.
    name: 'a Plan first plan that went ahead',
    shows: ['Bots and webhook triggers', 'Building it.'],
    play: (p) => {
      p.proposePlan('# Bots and webhook triggers\n\n1. Add a bots table');
      p.say('The plan is ready for you.');
      p.endTurn({ needs: 'you' });
      p.approvePlan();
      p.say('Building it.');
      p.endTurn({ needs: 'nothing' });
    },
  },
  {
    name: 'a thread the quiet inbox archived, brought back with Should have shown me',
    // The notes saying it was archived and brought back are the Mac's own,
    // like every archive note: only a login's notes go to the mirror
    // (sync.ts toMessageDoc), so the phone, the website and another Mac
    // show the reply alone (parity run, 23 Nov 2026).
    shows: ['Renamed the setting.'],
    play: (p) => {
      p.say('Renamed the setting.');
      p.endTurn({ needs: 'nothing' });
      p.quietlyArchived('A receipt for what was asked.');
      p.shouldHaveShown();
    },
  },
  {
    // Careful mode (runner/outside.ts): the notes that an email holds the
    // thread back and that Alex's message lifted it show everywhere, as they
    // say why its agent asked before sending.
    name: 'an email passed to a thread holds it back until Alex writes',
    shows: ['An email started this', 'I drafted a reply to Peter.', "You've written here"],
    play: (p) => {
      p.say('Asked Peter which voting rules he wants.');
      p.endTurn({ needs: 'nothing' });
      p.emailPassed('---- Email ----\nFrom: Peter <pb@example.com>\nSubject: Calendar voting\n\nEveryone picks their top three.');
      p.say('I drafted a reply to Peter.');
      p.endTurn({ needs: 'nothing' });
      p.send('Send it');
      p.say('Sent.');
      p.endTurn({ needs: 'nothing' });
    },
  },
  {
    // The reply is a card of its own on another Mac too, with whose it was
    // while the wait can be put back.
    name: "a reply wakes a thread waiting for someone's message",
    shows: ['Here are the test files.', 'Open in Slack', 'Priya has sent the test files.'],
    play: (p) => {
      p.say('Asked Priya for the test files.');
      p.endTurn({ needs: 'nothing' });
      p.replyWoke('Priya to send the test files', { from: 'Priya', app: 'Slack', text: 'Here are the test files.', at: '2026-11-20T01:00:00.000Z', url: 'https://example.slack.com/archives/C1/p1' });
      p.say('Priya has sent the test files.');
      p.endTurn({ needs: 'nothing' });
    },
  },
  {
    name: 'a reply with no card',
    shows: ['Just an answer.'],
    play: (p) => {
      p.say('Just an answer.');
      p.endTurn({ needs: 'nothing' });
    },
  },
  {
    // Mike changes the agent's email in its box on the Mac and sends it with
    // his answer: his bubble shows his words and a chip, not the line to the
    // agent and the raw fence (20 Nov).
    name: 'a message with an edited email draft on its end',
    shows: ['Send it', 'Your edited email', 'Sent your version.'],
    play: (p) => {
      p.say("Here's a reply:\n\n```email\nHi Geoff,\n\nCan you send it again?\n```");
      p.endTurn({ needs: 'nothing' });
      p.send("Send it\n\nI edited your draft. Use my version below exactly as it is, not yours:\n\n```email\nHi Geoff,\n\nI don't think it came through. Can you send it again please?\n```");
      p.say('Sent your version.');
      p.endTurn({ needs: 'nothing' });
    },
  },
  {
    // /council (experiment `council`): the runner writes the answer into
    // the thread as a reply, in a turn of its own with no CLI, and ends
    // that turn with a card of its own: what the thread's agent does with
    // the answer is the user's pick.
    name: "a council's answer arrives as a reply the runner wrote, with a card under it",
    shows: ["Council's answer", 'Answer A is the base.', 'Write the plan', 'Test the disputed point'],
    play: (p) => {
      p.say('Two ways to do it.');
      p.endTurn({ needs: 'nothing' });
      p.councilAnswered('### Decision\nAnswer A is the base.\n\n### Dissent\nB would keep the index on the phone.');
    },
  },
  {
    // While a council runs, every app draws its stage bar from the thread's
    // row (ThreadSummary.council): the stage it's at, a line per model, and
    // Finish now and Stop (Mike, 20 Dec 2026).
    name: "a running council's stage bar shows where it is and what each model is doing",
    shows: ['Measuring', 'Codex answered', 'Grok running Evidence 1', 'Finish now'],
    play: (p) => {
      p.say('Asking the council.');
      p.endTurn({ needs: 'nothing' });
      p.councilMeasuring();
    },
  },
  {
    name: 'Alex sends two pictures placed in his words',
    shows: ['should look like', 'They differ in colour.'],
    play: (p) => {
      p.say('Ready.');
      p.endTurn({ needs: 'nothing' });
      const dir = tmpDir('tb-scenario-');
      const pics = [1, 2].map((i) => {
        const file = path.join(dir, `p${i}.png`);
        fs.writeFileSync(file, makePng(4, 4));
        return { path: file, mediaType: 'image/png' };
      });
      p.send('this [Picture 1] should look like [Picture 2]', pics);
      p.say('They differ in colour.');
      p.endTurn({ needs: 'nothing' });
    },
  },
];
