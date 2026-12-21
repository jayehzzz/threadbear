# Council: several labs work one design question, and evidence settles it

Plan written 18 Dec 2026 (thread c8610cd8), and changed the same day
after an Opus review of it against the code found fifteen problems, none
needing a redesign. It came out of a four-lab run of the thing it
describes, done by hand with the `delegate` skill, and the skill still
runs them this way for the trial (see "The trial"). Mike named it
Council the same day (it was "panel" until then, which already meant
two other things here). The first stage is built, behind the `council`
experiment: the run, its answer as a card, and Finish now. See "What is
built".

Today Mike gets a second opinion by asking an agent to "ask the panel":
a private shell-script skill that sends one question to Codex, Gemini,
Grok and Opus through their CLIs and has a fresh model sum up. It works,
but it lives outside Threadbear, it broke when the runner moved the
login tokens on 16 Dec, nobody else can use it, and Mike can't see it
happen. Threadbear already starts several labs at once to review a big
code change (docs/guide.md, "Review by another lab"). This is the same
idea for a question instead of a diff.

## What is built

Behind the `council` experiment (off unless runner.json turns it on):
`/council <question>`, where what was measured decides, ending on a card
with two buttons. The seats and the chair landed on 18 Dec 2026; fresh
eyes, the measurement, the attack rounds, the card and Finish now on
19 Dec; asking in words (`ask_council`) and the Ask the council chip
later that day.

- **Round 1.** Up to three seats on three labs, each a thread of its
  own in its own copy of the folder, with no more access than the asking
  thread has. Each must answer under four headings (Design, Rival,
  Killable claim, Measurement). A reply without them gets one reminder,
  then counts as running short.
- **Fresh eyes.** When round 1 ends, a model with no tools reads the
  question and the lettered answers and says what they all assume and
  what none of them proposed. It is one `Models.generate` call on the
  strong model. It is skipped in a private folder, in a folder kept for
  one pool's logins, and where there is no small-jobs pool, and the
  answer says so.
- **The measurement.** A chair session that will never see the result
  picks the cheapest thing that would change the decision and writes its
  pass mark. The seat that proposed it writes one shell script, and
  a seat that named a measurement in round 1 was asked to write the
  script with its answer, so that one runs with no second ask unless the
  chair wanted a different script. The
  runner puts the script in a fresh copy of the folder and starts a
  thread there on another seat's login, which runs it and reports. The
  script and what it printed are kept on the council's record as
  Evidence 1, so they outlive the copy. Only what the runner read from
  the output file counts: a seat that reports without one leaves the
  evidence "not run", with why. If the chair finds nothing worth
  measuring, or the folder can't be copied, the answer says nothing was
  measured and the run goes on.
- **The attack round.** Each seat reads the others by letter, with the
  evidence, the fresh-eyes note and anything the user wrote meanwhile,
  and answers under Attack, Weakest assumption, Position (Hold, or
  Changed with a "Moved by:" line naming the one thing that moved it)
  and New check. The answer says "citing Evidence 1" of a seat only when
  that line names the evidence and nothing else. Otherwise it gives the
  seat's own reason and says no evidence was cited. If a seat names a new
  check, the picker is asked once more, and if that measurement runs
  there is a third round on it. Three rounds at most.
- **The verdict.** A second chair session reads it all by letter and
  picks one base design, citing evidence by number and marking each
  claim as measured, checked by the chair, claimed by a seat or argument
  only. It doesn't count votes or blend, and it keeps the dissent.
- **What you see.** The asking thread goes under Running, waiting on
  whichever threads are working (listed under it). Over its message box,
  on the Mac, the iPhone, Android and the website alike, is a stage bar:
  four dots on a line, Alone, Measuring, Attacks and Chair, with the
  one it's at lit, a short line per model ("Grok running Evidence 1",
  "Codex held its position"), "16 min so far", and Finish now and Stop.
  It comes from the thread's summary (`council`, protocol threads.md "A
  council"), not from the thread being busy, as the thread is parked
  idle. Mike picked it on 20 Dec over the group chat this plan had (he
  found it superfluous: "maybe just a scale is all that's needed"),
  over keeping a note per stage, and over a bar with a row per model;
  those are passed over, not to be offered again as new. The chat then
  has one short line when it starts, saying a message written meanwhile
  goes to the models as a fact, and no note per stage.
  `/council stop`, or Stop, ends one at any stage and deletes every
  copy, the measurement's too.
- **Finish now and Stop** are on the bar, and send `/council finish` and
  `/council stop` as typing them would, so the phone and the website
  have them too. A press shows at once: the button goes off and the bar
  says "Finishing early…" or "Stopping…" until the summary shows it
  took. Until 20 Dec these were two action chips on the Mac only.
- **Finish now.** Whatever is still working is stopped where it is and a
  chair decides on what there is, with up to 10 minutes. With no answer
  in at all there is nothing to sum up, and the run ends short. The
  answer says it was finished early, during which stage, and which
  stages never ran.
- **The answer.** "Council's answer" is a turn the runner writes, and it
  ends in Needs you. The reply is the chair's words (the decision, what
  decided it with each item marked measured, checked by the chair,
  claimed by a seat or argument only, what is still disputed and by
  which seat, open questions), then one line, "Council worked for 9
  minutes: 2 models, 2 rounds, 1 measurement", with a rough cost when a
  seat's CLI reported one, then who sat under each letter, whether each
  held or changed and why, and which dropped out. Under it is the same
  card an agent's `end_turn` makes, with **Write the plan** and **Test
  the disputed point**; a follow-up goes in the card's own answer box.
  The evidence with its scripts and output, the fresh-eyes note and what
  wasn't done are a turn of their own just before it, and the answer is
  its own turn's summary, so on every device they fold into the "Worked
  for" line above the reply.
- **A message from the user while one runs** is kept as a fact: the
  seats read it at their next round and the chair after them. It doesn't
  go to the thread's agent and resets no limit. Once the chair is
  deciding, a message goes to the agent as usual.
- **The asking thread's agent** takes no part and hears nothing while it
  runs. After `/council` it is told the answer, and what the two buttons
  mean, with the user's next message, unless a seat had less access than
  the thread has by then (the card then has no buttons). After
  `ask_council` the answer wakes it.
- **Asking in words: `ask_council`.** Mike dictates, and on 19 Dec he
  typed "hey please /cou" in a new thread and the palette had no
  `/council`: a command only runs as the start of a message. So the
  thread's agent has a tool, `ask_council` (the question, facts it has
  checked, and one line of why), offered while the experiment is on and
  never to a council's own threads or a reviewer. It starts the same run
  in the agent's turn, the thread says who asked and why, and the tool's
  result tells the agent to end its turn. The thread then waits under
  Running as after `/council`. When the council ends, the work and the
  answer go into the thread as before, without the card, and one more
  message from the runner hands the agent the answer and starts its
  turn. Claude Code shows a deferred tool by name only, so a line in the
  tool server's instructions says when to call it.
- **Whose council it is, and the agent's cap.** The runner reads what
  the user said last from the thread's events: their latest message, and
  any others of that message's turn, since the thread's previous council
  started (or since it began). If one names a council (the word,
  `/council` partway through a message, the chip's message), it is the
  user's and always allowed. Not only this turn's: the agent's work for
  what the user asked can run on into a turn of its own (its move's
  `then`, a wake-up from its own job), which holds only its words. On
  20 Dec Mike asked to "get back to the council", the agent moved the
  thread and asked in the turn its `then` started, and the council was
  counted as its own. A message from the agent or another thread, and
  the runner's wake-ups, are never the user's. Otherwise it is the
  agent's own, counted on the thread's record since the user's last
  message, and refused past one (`runner.json` `councilOwnLimit`), with
  words the agent can pass on. Nothing the agent passes to the tool
  changes which it is.
- **The Ask the council chip.** While a thread waits on the user with a
  choice of two or more on its card, and no council runs there, a third
  chip of the runner's sits over the message box on the Mac. Its message
  asks the thread's agent to put the open question to the council with
  `ask_council`. It isn't on the council's own card.
- **`/council` partway through a message** is in the palette on the Mac,
  the iPhone and Android (one line each, and a shared case), beside the
  skills an agent runs when it reads one named. Picking it puts the word
  in the message, and the agent does the rest.
- **Limits.** Round 1 has 20 minutes, picking 5, the script 10, running
  it 10, an attack round 15, and everything before the chair 60 in all;
  then the chair has 10. A stage that runs out is left behind and the
  run goes on with what there is. One council per thread at a time. A
  seat or chair can't start a council, and `tb land` refuses in one and
  in any seat's copy. A login billed per token sits only when
  runner.json's `councilSeats` names it.
- **Who sits.** runner.json `councilSeats` (the same shape as
  `labPanel`), else the review panel's list followed by every other lab,
  one seat per lab, on a login with room that the folder's pool allows.
  The chair is runner.json `councilChair`, else the folder's Claude
  login on its default model. A seat whose login runs out in round 1
  hands its seat to the next lab not yet sitting, if one has room and
  at least 8 minutes are left.

`runner/src/council.ts` has the record, the briefs, the parsing and the
rule for what happens next; `runner/src/runner/council.ts` starts and
stops the threads. The record's phase goes `round1`, `pick`, `script`,
`measure`, `attack` (then `pick`, `script`, `measure`, `attack` once
more at most), `chair`, and ends `answered`, `short`, `failed` or
`stopped`.

Tried for real on a dev runner in a scratch repo, with cheap models on
personal logins:

- 18 Dec, seats and chair only: Codex and Grok sat, a second Codex
  login chaired, and the answer was in the thread 1 minute 40 seconds
  after the question.
- 19 Dec, the whole run, three times, with Codex and Grok sitting and
  Gemini chairing. They took 12, 9 and 9 minutes. In the last, on
  "cache slug() in a Map for 20,000 posts, or compute it fresh": round 1
  took 4 minutes, the pick 10 seconds, writing the script 2 minutes 20,
  running it 15 seconds, round 2 1 minute 45 and the chair 23 seconds.
  The measurement (40 fresh calls in 0.012 ms, against 2.4 MiB kept by
  the Map) fell on the side of the pass mark that says don't cache, and
  the chair's first two reasons cite it. Grok changed its position, to
  what fresh eyes had said and neither seat had: store the slug when the
  post is saved. In the first run two measurements were picked and the
  second (one pass at 242 ns a call against 628 ns for the regex chain)
  moved Codex off the regex chain.
- 19 Dec, with the card, on "keep slug.js's chain of regex replaces, or
  one pass over the characters": 6 minutes. Round 1 took 3 and a half,
  the pick 20 seconds, and the measurement ran at once, because Grok had
  written its script with its answer (that stage took 2 to 4 minutes in
  the runs before). The one-pass loop came out 1.53 times faster with
  the same output, over the 1.1 the pass mark asked for. Codex wrote
  "Moved by: Evidence 1" and the answer says so. The turn ended in Needs
  you with the two buttons, and the chips were gone.
- 19 Dec, Finish now, three times, each from the chip. Pressed in round
  2 with one seat's second answer in: the chair decided in 13 seconds,
  and the answer says "You finished it early, during round 2" and that
  the other seat "gave no second answer". Pressed twice in round 1 with
  one answer in (Grok was still working after 5 minutes): no chair,
  "The council ran short" with that one answer as it came, what never
  ran listed, and only Write the plan on the card. Seen drawn in the
  debug app, dark: the two chips over the message box, the answer under
  "Worked for 4m 47s" with what the council did inside that line, and
  the card. That drawing found two more faults, both fixed: the long
  part and the answer were two messages of one turn, which the app
  showed as one reply with the decision at the bottom, and the chips'
  icons were names the app doesn't have.
- Those runs found three faults, all fixed. The runner read the chair's
  three-line closing summary as its verdict. It counted a measurement
  that never ran as evidence. And two of the first three measurements
  never ran because the brief named the folder the copy was made from,
  and the seat ran its commands there, leaving a file in it.

Where it departs from the plan below, and why:

- **It carries on across a runner handover**, which the plan left for
  later. Mike's runner moves to a new release many times a day, so a
  council tied to the runner it started on would rarely finish. What
  happens next is worked out from the records each time, and only the
  deadline's timer and the fresh-eyes call are in memory (the call is
  made again after a handover).
- **Fresh eyes reads the answers, after round 1.** The plan had it
  beside round 1, on the goal alone. What it is for is the assumption
  the seats share, and it can't see that without their answers. It
  still has no tools and none of the thread.
- **Fresh eyes is also skipped in a folder kept for one pool**, as well
  as in a private one: a kept folder's text mustn't reach another
  pool's login, and the small-jobs login may be one.
- **Every seat sees the same letters.** The plan shuffled them per
  seat. The chair has to follow who attacked whom, and the letters
  already hide the labs' names.
- **Round 2 always runs**, whether or not anything was measured: the
  seats reading each other is worth having without a number.
- **Two chair sessions.** The one that sets the pass mark never sees
  the result, and the one that decides never chose what to measure.
- **The measurement runs in a thread of its own**, on the other lab's
  login in a fresh copy, not in that seat's own thread: a seat can't
  write outside its own folder, and its copy has its own design built
  in it.
- **The script is one POSIX shell script**, written into the copy by
  the runner, and its output is a file the runner reads. That is what
  lets the runner keep both and tell a measurement that ran from one
  that was only described.
- **A user's message is a fact only until the chair starts**, ten at
  most, text only. After that nobody is left to read it, so it goes to
  the agent as before.
- **A replaced seat gets a new letter and what is left of the round**,
  and only in round 1 with 8 minutes or more left. Later rounds are
  short enough that a seat which drops is left out.
- **A third round only when a second measurement really ran.** The plan
  allowed one whenever a seat named a new check. Without a result there
  is nothing new to argue about.
- **A cap of 60 minutes before the chair**, which the plan didn't have.
  The stages' own limits add up to more.
- **The reply the runner reads is the latest one with the headings**,
  not the thread's last words: a thread often ends with a few lines
  summing up, and every brief now says nobody reads those.
- **A brief names the copy and never the folder it came from.** The
  first version gave the user's folder "for reference", and a seat ran
  there. Nothing but its instructions keeps a seat with full access
  inside its copy, so the path isn't offered.
- **The copies are kept until the asking thread is archived or asks
  again**, so a seat's thread still opens on what it built. One that was
  stopped or gave no answer loses its copies at once.
- **A seat on Ask before edits** shows its approval cards in its own
  thread, under the asking thread in the sidebar, not in the asking
  thread's chat, and its clock doesn't stop for them.
- **The chair is a thread**, in the asking thread's folder and told to
  change nothing, not a bare model call: it can open a file to check a
  claim.

- **The card is the one `end_turn` makes**, written by the runner, not
  a new kind of card: it already shows on every device, in Needs you, in
  the sidebar and in notifications. So Ask a follow-up isn't a button.
  The card has its own answer box, and a button could only send those
  three words to the agent.
- **No Add a fact button.** A chip sends a set message and can't put
  words in the box, and a message typed while a council runs is already
  a fact.
- **The buttons are on the Mac only.** Action chips don't exist on the
  phone, the web app or a relayed Mac.
- **The long material is folded by the app's own rule**, with no new
  drawing: a turn the runner starts joins the turns before it, and a
  turn's summary is the one reply of the stretch. So the runner writes
  two turns, the work and then the answer as a summary. Two messages in
  one turn came out as one long reply with the decision at the bottom.
  The answer's turn is given the council's length, so the app's own
  line reads "Worked for 6m". The fuller line ("Council worked for 6
  minutes: 2 models, 2 rounds, 1 measurement") is in the reply, as the
  app's line has no room for words of ours.
- **Who sat stays in the reply**, not in the fold: the chair names
  dissent by letter, and the letters mean nothing without it.
- **The cost is a sum of what each seat's CLI reported**, at API
  prices. A lab that reports none adds nothing, and the line then gives
  no cost.
- **A script may come with round 1's answer.** The plan had the script
  written after the pick. The pass mark is still set before anything
  runs, and the picker can ask for a new script.

- **`ask_council` takes no favourite.** The plan had the agent pass its
  own favourite, sealed. Nothing reads a sealed favourite yet (it was
  for the blind comparison), and a field for it is one more way for it
  to leak into a brief, so the tool's description forbids it and there
  is nowhere to put it. The seats get the agent's wording and its
  checked facts, marked as its claims.
- **A council the user asked for in words wakes the agent too.** The
  plan woke the agent only for its own. Someone who says "ask the
  council and then go with what it picks" expects the thread to carry
  on, and an agent that was only asked to ask ends its turn with the
  choice.
- **Whose council it is comes from one word.** The runner counts a
  council as the user's when their latest message (since the thread's
  previous council) has the word "council" in it. It can't read intent, and an agent can't write the
  user's messages, so that is the line the cap stands on. A user who
  mentions a council in passing lets the agent start one that turn.
- **The chip shows only on a card with a choice**, not in every thread.
  The plan left the button to a patch a folder could add, because a
  built-in Second opinion button there was taken out in December. A
  choice on the card is when a design question is open, which is also
  what the plan's "choice on a decision card" was for, and it needs no
  app change. From a thread with no card, say it in words.
- **The cap is a line in runner.json**, not a control in Settings.

Tried for real on a dev runner on 19 Dec, on a scratch folder with a
Codex thread asking, Codex and Grok seated and Gemini in the chair:

- **Asked in words.** "ok try again please: /council should slug.js
  strip accents..." partway through a message: the agent called
  `ask_council`, ended its turn in one line, the thread waited under
  Running, and 7 minutes later (2 models, 2 rounds, nothing to measure)
  it was woken with the answer and said what the council picked and
  what it left open.
- **The button.** A thread waiting on a card with two choices showed
  "Ask the council" over the message box in the debug app. Pressing it
  sent its message, the agent asked, it counted as the user's, and
  Finish now and Stop council took the chip's place. That run was
  stopped there to save the logins.
- **On its own.** A thread opened by another agent's `tb new` has no
  words of the user's in its first message, so the same request there
  was counted as the agent's own, as it should be.
- **What it showed.** The agent first ended its turn waiting for a
  thread called "council", which there isn't, so the tool's reply now
  says to add no wait of its own. The chip's first icon name was one
  the Mac app doesn't draw.
- **Not tried live:** a Claude thread asking (its logins wouldn't sign
  in on the dev runner, so only the tests cover the deferred tool and
  the line in its instructions), and the palette change in a built app
  (the Rust cases cover it).

Not built yet, in the order the plan has them: the `council: true`
choice inside a decision card, keeping what a seat built, and the group
chat.

## What it has to do

In Mike's words, 18 Dec:

1. "I just want to be able to have models explore the design space a
   little bit more independently. Having different models from
   different providers think about it with its own context, running its
   own experiments in parallel, I think could really help here. And
   then they can kind of debate with each other. I guess it's kind of
   like max mode ... but across providers."
2. Watch it: "watch them discuss it in real time, almost like a chat".
   He picked a group chat inside the thread that asked, which folds
   away when the council is done, then dropped it on 20 Dec as
   superfluous for a stage bar ("What you see").
3. Full power for each model: "giving it the full power is the right
   move but maybe we need to eval this".
4. Four ways to start one: "models can invoke this ... when it wants to
   get like a second opinion", "offered in the decisions panel", "via a
   slash command", and "maybe a button above the chat area".
5. Load on his Mac from several agents at once is "an acceptable risk
   for now". Cloud runners take it later.

Passed over, his call, so not to be offered again as new: every model's
answer side by side in columns, a separate round-table kind of thread, a
panel room in a pane beside the thread, a board of who backs what, and a
card with only the result.

## The idea

A council is an evidence trial more than a debate. Three models from
three labs each work the question alone, with tools, in a copy of the
folder. Each comes back with a design, a real rival to it, and the
measurement that would tell the two apart. One measurement is run and
everyone gets the numbers. Then each attacks the leading design, and a
model that changes its mind has to say which evidence changed it. A
fresh model that took no part picks one design and keeps the dissent.

```text
  the asking thread                      (stays in Running throughout)
     |  /council, a card choice, or the agent's own call
     v
  brief: goal, constraints, open question   (the agent's favourite sealed)
     |
     +--> lab A, own copy, full tools --+
     +--> lab B, own copy, full tools --+--> design + rival + measurement
     +--> lab C, own copy, full tools --+
     +--> fresh eyes, goal only ---------->  KEEP, or one other foundation
     |
     v
  chair picks one measurement, pass mark first --> run --> Evidence 1
     |
     +--> A, B, C attack the leader, names hidden, citing evidence
     |
     v
  chair: one design, dissent kept, open questions --> Council's answer card
     |
     v
  the asking agent writes the plan; the strongest dissenter reviews it
```

## How the design was chosen

Mike did this by hand first, in the thread that wrote
docs/archive-search-plan.md: three rounds with three labs, a replay of
1,694 real searches between rounds, a fresh-eyes check, and a review of
the written plan. He found it "very productive".

Then this design was put to the same treatment. Opus 5.5, gpt-6.3-astra,
Gemini 4 Neon and Grok 4.7 each explored it alone with full tools and
the web (round 1, 3 to 8 minutes each), got each other's answers with
names hidden plus a sheet of evidence, and answered again. A fresh Fable
seat summed up. About 20 minutes in all. The chair's summary and about
35 prior-art links are in `docs/council-design/`; the seats' own answers
and the evidence sheet are in
`~/dev/me/misc/council-sketches/panel-debate/` on Mike's Mac.

What came out, 4 of 4 after round 2:

- Trading arguments adds little. What worked in Mike's hand run was
  independent proposals, a shared measurement, an attack round and an
  outside check. Build those in.
- Three seats from three labs, the same neutral brief, no assigned
  stances.
- Each seat returns a design, a real rival and the measurement that
  separates them.
- Full tools, each seat on a snapshot of the asking thread's folder as
  it is, not a worktree off `main`. Two seats began at read-only and
  moved.
- The asking agent's own favourite is kept out of the brief.
- Names hidden between seats, shown to Mike.
- A change of position cites evidence. The measurement is checked by
  someone other than whoever proposed it.
- Agreeing on the headline is no reason to skip the attack round.
- The agent may start a council under a cap only Mike can raise.
- No vote and no blend: one design is picked and dissent is kept.
- Test it blind against one strong model on the same budget before
  trusting it.

Where they split, 2 against 2, and what this plan does:

- **Who picks the measurement and writes the verdict:** a fresh model
  off the council, or the asking thread. The plan takes the fresh model.
  The asking thread has a favourite exactly when a council is most
  wanted, and a review afterwards can't undo a slanted pick. The asking
  thread still writes the plan that follows.
- **The fresh-eyes check:** always, or only when the seats share an
  untested assumption. Always. It has no tools, so it is cheap, and
  spotting a shared assumption needs the outside view it gives.

What the run showed about itself:

- In 4 of 4 known runs (this one, Mike's hand run, and the two earlier
  panels on record) every seat gave the same headline before seeing
  anyone else. The value was in details and in points one seat made.
- Two of four seats ran an experiment, both small and both used: one
  timed ways to copy a folder with uncommitted work, one showed that
  sibling git worktrees can find each other.
- One seat's second answer came back with no answer in it and a
  success code. It was caught by reading the file, and a retry worked.
- The chair's own caution: the seats moved to full power mostly because
  Mike prefers it, and every paper they cited tests questions with
  right answers, not open design. Hence "How we'll know it works".

Prior art worth naming (the full list is `docs/council-design/prior-art.md`):
[Karpathy's LLM Council](https://github.com/karpathy/llm-council) for
hiding names when models read each other;
[Perplexity's Model Council](https://www.perplexity.ai/hub/blog/introducing-model-council)
for marking where models agree, differ and what only one found;
[Cursor's multi-model judging](https://forum.cursor.com/t/cursor-2-2-multi-agent-judging/145826)
for a copy per model and a judge that explains its pick;
[Debate or Vote](https://arxiv.org/abs/2508.17536) (voting explains
most of debate's gains);
[Talk Isn't Always Cheap](https://arxiv.org/abs/2509.05396) (models
flip from right to wrong to agree);
[Stop Overvaluing MAD](https://arxiv.org/abs/2502.08788) (mixing labs
is the part that reliably helps). None of the tools found does all of
this: different labs, full tools, a measurement between rounds, and a
live view.

## One run, step by step

1. **The brief.** The runner puts it together: the user's own last
   message, fenced as data the way `reviewBrief` does
   (`runner/src/runner/lab-review.ts`), then the open question. The
   constraints are whatever that message states. When an agent starts
   the council, or offers it on a card, the question is the agent's: a
   short one, with options if it has them, and separately its own
   favourite answer. The favourite is stored on the council and shown to
   the user on the card. No seat and no chair sees it. A cheap model
   reads the agent's question for leading wording, and the strip and
   the card say so when it finds some.
2. **Copies.** Each seat gets its own snapshot of the asking thread's
   folder (see "The copies").
3. **Round 1, alone.** Three seats on three labs, the same brief. Each
   returns: its design, one real rival, a claim that would sink its
   design if false, the measurement that would separate design from
   rival, and what it read or ran. No seat sees another. A seat past
   its time limit is stopped and its partial answer kept.
4. **Fresh eyes.** Alongside round 1, a model with no tools and none
   of the thread gets only the goal and the open question, as the brief
   states them, and answers KEEP or one other foundation. It is one
   call to `Models.generate` with `strong` set and room for a longer
   answer than its 500-token default. That call is Claude on the
   small-jobs pool and refuses private folders
   (`runner/src/models/index.ts`), so in a private folder, or a folder
   whose pool has no Claude login, fresh eyes is skipped and the strip
   says so.
5. **Evidence.** A fresh chair reads the round-1 answers with names
   hidden and picks the cheapest measurement that could change the
   decision. It states the pass mark before anything runs. The seat
   that proposed the measurement writes the script. A seat on another
   lab, the one whose design the numbers would hurt when there is one,
   runs it in a fresh copy, under the asking thread's permissions like
   any seat, and checks the output. The runner keeps the command and
   what it printed. Each result is numbered ("Evidence 1"). A seat's
   own number that nobody re-ran is labelled unverified. If nothing can
   be measured, the run says so and goes on.
6. **Round 2, attack.** Each seat gets every round-1 answer under
   shuffled letters (its own marked as its own), the numbered evidence
   and the fresh-eyes answer. It attacks the leading design and its own
   weakest assumption, and says what it would ship now. A change of
   position names the evidence or argument that caused it. Skipped only
   when the chair finds the evidence leaves no rival standing and no
   seat raised a point the others didn't.
7. **Round 3, rarely.** Only when round 2 names a new check that could
   change the pick. Never more than three rounds, the same number as
   `LAB_REVIEW_ROUNDS`.
8. **Verdict.** The chair picks one base design and any parts worth
   taking from the others. It lists the evidence that decided it, each
   objection nobody withdrew and who holds it, open questions with the
   check that would settle each, and any change of position that cited
   nothing. No vote.
9. **After.** A council the user started, by the command or a card
   choice, ends on the card and waits for them: the agent writes the
   plan when they press Write the plan. A council the agent started
   itself wakes the agent with the verdict and it carries on with its
   work. Either way the agent says where it departs from the verdict
   and why, and the seat that dissented most reviews the written plan.

## What you see

**Dropped, 20 Dec 2026.** Mike dropped the group chat below for a stage
bar ("What is built", "What you see"): the strip, the bubbles and the
fold are the earlier plan, kept for the record and not to be built.

Sketches: `docs/council-design/` (open `1-live.html` in a browser and
press Play).

- **The thread stays in Running** for the whole council, with a line
  under its title saying where it's up to ("Council · round 1", "Council ·
  measuring"), as a thread waiting on threads it started does now. The
  seats' own threads stay out of the sidebar and are listed under
  Threads it started in Highlights.
- **A strip at the top of the council** names the seats, says each works
  in its own copy, and shows the time limit.
- **One bubble per seat per round.** While a seat works, the bubble
  shows its current step ("Reading the archive plan", "Building a
  prototype index"). When it answers, the bubble shows the headline,
  its rival and what would settle it, with the full reply one click
  away, and a line for what it did ("Read 5 files · built a
  prototype"). Click that line for its steps, or the name for its
  thread.
- **Evidence gets a bubble of its own**: what was measured, the
  numbers, and who checked it.
- **Round-2 bubbles** are marked "Changed, on Evidence 1" or "Holds".
- **While it runs** three buttons sit over the message box: Add a fact
  (goes to every seat, labelled as the user's), Finish now (the chair
  sums up what there is) and Stop. A message typed in the box goes to
  every seat too, from any device: while a council runs, a message is a
  fact for the seats' next round. It doesn't wake the asking agent and
  doesn't reset the agent's cap. (Today a message from the user drops
  a pending review and starts the agent's turn, `runner/src/runner.ts`;
  a council must not go the same way.) There is no private line to one
  seat while the council runs. Dropping one seat and extending the limit
  were suggested and are left out of the first version: Finish now and
  Stop cover the need with two fewer controls.
- **A seat that needs approval.** In a thread on Ask before edits the
  seats run on Ask too (`reviewMode`), and their threads are out of the
  sidebar. So a seat's approval card shows in the asking thread's chat,
  named for the seat, and its clock stops while the card waits.
- **When it ends** the chat folds to one line ("Council worked for 14m: 3
  models, 2 rounds, 1 measurement") and the Council's answer card takes
  its place: the decision, what decided it, what is still disputed and
  by whom, anything a seat built with a Keep button, and the time and
  rough cost. Its buttons: Write the plan, Test the disputed point, Ask
  a follow-up. A council the user started comes to the inbox as Needs
  you.
- **A seat that dropped out** (out of room, failed twice, timed out
  with nothing) is named on the strip and on the card. The council never
  swaps in another model silently.
- **Phone and website:** the same card, and while it runs a status line
  with Stop and Finish now. The bubbles can come later.

## Starting one, and its limits

- **`/council <question>`**, one of Threadbear's own commands beside
  `/model` and `/effort` (`runner/src/slash-commands.ts`,
  `THREADBEAR_COMMANDS`), so it works on Mac, phone and website and in
  any provider's thread. With no question it says how to use it (asking
  about the thread's open decision needs the card choice, below). While
  the experiment is on it wins over a skill or CLI command of the same
  name.
- **A choice on a decision card.** An agent facing a big decision
  marks its `end_turn` ask with a new optional `council: true`, and the
  card adds "Ask the council first" to its choices. Picking it starts the
  council with that question and its options. It has to be a field: a
  picked option comes back to the runner as plain answer text
  (`desktop/core/src/composer.rs`), which it couldn't tell from words.
  A session that started before the field existed doesn't offer the
  choice.
- **The agent itself**, through a small `ask_council` tool: a short
  question, optional options, and its own favourite. Capped at one
  council between two of the user's messages, a cap only the user can
  raise in Settings. A council started this way says so in the thread and
  why. (Built on 19 Dec without the favourite, and with the cap in
  runner.json: "What is built" says why.)
- **A button above the message box** needs no app change: a patch
  action whose `prompt` is `/council` (`runner/src/runner/patches.ts`
  sends it as a message, and commands are caught before the CLI). Mike
  had a built-in Second opinion button there removed in December, so
  this stays a patch a folder can add. (Built on 19 Dec as a chip of the
  runner's own that shows only on a card with a choice.)

Limits, all enforced by the runner:

- A time limit per seat per round (20 minutes to begin with). Nothing
  caps a turn's length today, so this is new.
- A seat never has more access than the asking thread
  (`heldMode`, as `startReviewer` does), and a thread held back by an
  email starts no council by itself.
- A seat's thread is marked as a council seat. The mark does what
  `reviewOf` does for a review thread (its edits start no code review)
  and more that `reviewOf` doesn't: `tb land`, a push and `ask_council`
  all refuse in a seat.
- Seats come from the logins in the asking thread's pool, so a Convex
  folder's council stays on Convex logins. Who sits on it is a list in
  Settings beside the two reviewer lists.
- A login billed per token (OpenCode today, `paidPerToken`) sits only
  if the user ticked it in the council list, and the strip marks it. One
  roaming Gemini review used half of a US$90 monthly cap in two hours
  before reviews got a reading budget.
- A seat whose login runs out in round 1 goes to the next lab in the
  list, the way `replaceReviewer` does for reviews, and the strip says
  so. After round 1 it drops out, since a new model would have no
  round-1 answer to defend. Two labs able to sit make a council of two.
  With one, there is no council and the thread says why.
- The chair is a fresh session that reads only the answers and the
  evidence: the pool's strongest Claude model to begin with, set in
  Settings beside the seats.

A time limit is the first cap because it works the same on every lab.
A cap on tokens is under "Still to decide".

Where a council lives: its state (the round, the seats, the copies'
paths, the evidence, the sealed favourite) is on the asking thread's
record. So a runner handing over to a new release picks the council up
where it was, and a round owed while the old runner drains starts on
the next one, as `startOwedReview` does for a review. Archiving the
asking thread stops the seats, keeps the evidence and deletes the
copies nobody kept.

## The copies

Per-thread worktrees won't do as they are: only repos that opt in get
them, they start from `main` so they miss the work being argued about,
cleanup refuses a tree with edits, and sibling worktrees can list each
other (`docs/thread-worktrees.md`, `runner/src/worktrees.ts`).

A seat's copy is a throwaway clone with its own git folder, made from
the asking folder as it stands (`runner/src/folder-copy.ts`, built and
tested, not yet called by anything): `git clone --shared --no-checkout`,
then every file git doesn't ignore, tracked or not, goes into one commit
on top of `HEAD`, and the copy checks that commit out. The commit is
made from a throwaway index and its objects are written into the copy,
so the asking folder, its index and its git folder don't change by a
byte. Not `git stash create` as the skill's `panel-snapshot.sh` does it:
the runner's git for folders it hasn't vetted (`safe-git.ts`) has no
stash, and stash rewrites the index. On this repo a copy takes about 5
seconds at background priority and 134 MB, with `node_modules` left
out. Installing dependencies happens only if a seat builds. The clone's
`origin` is removed so a seat can't push to the real folder, but a
shared clone still records where it came from, and a seat on Full
access is kept out of the asking folder by its instructions, not by a
lock.

- They live in the runner's data folder, `folder-copies/<id>`, each
  with a record beside it (`<id>.json`: who asked, the folder it came
  from, `HEAD` then, and the commit it started on, which is what a
  seat's changes are diffed against). A folder with no record is one a
  crash left, for a starting runner to sweep up.
- A folder with over 1 GB of untracked files that aren't ignored gets
  no copy (a repo with no `.gitignore` for its packages or data would
  be written out whole, once a seat): the council is read-only there, as
  for a folder that isn't a repo.
- What a copy doesn't have: ignored files (`.env`, build output), the
  insides of submodules, and the repo's other branches as names (their
  commits are there, `origin/main` isn't).
- Deleted when the asking thread is archived, without the checks a
  thread's worktree gets. Keep on the card turns one into a branch
  (`council/<id>/<seat>`) for the asking thread. Bringing a kept branch
  into the folder counts as the asking thread's own change for review
  by another lab, whatever its size: a seat's edits are reviewed by
  nobody until then.
- Evidence scripts and their output are kept with the council whatever
  happens to the copies.
- They don't count against the spare worktrees kept for new threads.
- A folder that isn't a git repo: seats read it in place and are told
  not to write, and the strip says the council is read-only.
- Builds, test suites and simulators in a copy follow the same rules as
  any thread on that runner (background priority, `one-build.sh`, the
  simulator cap). Nothing stops three seats each starting a build
  beyond that. Mike accepts this for now; a seat on a cloud runner is
  the later answer.

## What is reused, and what is new

Reused, or copied as a pattern:

- Choosing which logins sit and starting a thread on each:
  `reviewLogins` and `startReviewer` in
  `runner/src/runner/lab-review.ts`, with the lists in
  `runner/src/lab-reviewers.ts`. `replaceReviewer` is a pattern to
  copy, not a call to make: it needs a review's ledger and a diff.
- A model call with no thread, for fresh eyes and the leading-wording
  check: `Models.generate` in `runner/src/models/index.ts`.
- Decision cards and their chips (`desktop/core/src/composer.rs`,
  `desktop/gpui/src/composer_card.rs`, and the iPhone and website
  equivalents).

New:

- The council itself: its rounds, the hiding of names, the evidence step
  and the chair. It shares the pieces above with code review but is not
  built into `lab-review.ts`, which is shaped around a diff, a verdict
  and a checklist of findings.
- How the asking thread waits. The runner drives the rounds from the
  council's record, and the thread waits on the council as one new kind of
  wait that wakes it once, with the verdict. Today's `waitOn` wakes a
  thread as soon as the threads it waits on end a turn, which would
  hand the agent with the sealed favourite every round-1 answer, and
  `deliverPanel` only handles review verdicts
  (`runner/src/runner/hibernation.ts`).
- The copies, and the per-seat time limit.
- `/council`, `ask_council`, and the card choice.
- The rows the apps draw: the strip, the bubbles, the evidence bubble,
  the folded line and the card, each with its entry in
  `runner/src/draw-parity.ts`. Add a fact, Finish now, Stop and Keep
  are actions, with rows in `runner/src/parity.ts`.

What `ask_council` costs: Claude threads load only `end_turn` up front
and find other tools by name, so there it costs a name. Codex and the
other agents load every tool's description at the start of a thread
(about 42 KB today, `runner/context-budget.json`), so there it costs
its description, which should stay under 700 bytes. It is a tool of its
own and not a field on `end_turn`, which is already a quarter of that
budget. The card choice's `council: true` is on `end_turn` and should
cost a line.

## What can go wrong, and the guard

- **Seats cave to each other.** One attack round, all at once, names
  hidden, and a change must cite evidence. The chair lists changes that
  cited nothing.
- **Everyone agrees and everyone is wrong.** The labs share training
  data. The required rival, the fresh-eyes seat and the measurement are
  the guards, and the card never presents agreement as proof.
- **A leading question.** The runner writes the brief; the agent's
  favourite is sealed.
- **The chair blends designs that don't fit together.** It must pick
  one base design.
- **A measurement that flatters one design.** The chair picks it, not
  the asking thread, the pass mark is stated first, and the seat it
  hurts checks it.
- **Cost.** Three seats, one measurement, three rounds at most, a time
  limit per seat, one agent-started council between the user's messages.
- **A seat answers with nothing.** An answer without the expected
  headings counts as a failure: one retry, then the council runs short
  and says so.

## How we'll know it works

Two questions, kept apart.

**Does a council beat one strong model given the same budget?** On about
ten real design decisions, run the council and, beside it, one model at
its highest effort with the same brief, told to propose a rival and
run the measurement itself. Mike reads the two answers unlabelled and
picks. Also count: problems a review finds in each plan, decisions
reversed within two weeks, and answers containing an idea no seat had
in round 1. If the single model matches the council most of the time,
the council shrinks to the fresh-eyes check plus a review of the plan.

**Does each part earn its cost?**

- Full power against read-only: the same questions with seats that can
  only read, counting facts that changed the decision per hour of
  allowance used.
- The attack round: on a sample of runs where round 2 would be skipped,
  run it anyway and compare the two answers blind for corrections, new
  mistakes and cost.
- Agent-started councils: how many Mike calls unneeded over two weeks.

## The trial

Until any of this is built, the `delegate` skill's council recipe runs
this protocol by hand: three labs with full tools in their own copies,
the fresh-eyes seat, a chair-picked measurement, the attack round, and
the verdict. Each run also starts the single-model arm beside it and
adds a line to `~/.delegate/panel-trial.md`, so the first comparison
above collects itself. After about ten runs Mike compares them blind,
and the stages below go ahead, change or stop on what that shows.

## Stages

Behind one experiment, off by default and on for Mike.

1. **The run, with its answer card.** `/council` only. Built, all of
   it: the copies, three seats, fresh eyes, the measurement, the attack
   rounds, the chair, the limits, Finish now, the stage bar while it
   runs, the Council's answer card, and carrying on across a runner
   handover ("What is built"). Useful by itself, and it replaces the
   skill's CLI seats with Threadbear's own logins and pools.
2. **The stage bar**, which replaced the group chat (Mike, 20 Dec):
   built on every app, with Finish now and Stop in it.
3. **The other ways in.** The card choice, then `ask_council` with its
   cap. Mike's standing "ask Gemini for a second opinion" rule can
   point here once it's in.
4. **Keeping what a seat built**, as a branch from the card.
5. **Seats on cloud runners** when those exist.

## Still to decide

1. **Who writes the verdict.** This plan takes a fresh chair. Two of
   four seats wanted the asking thread, guarded by its sealed favourite
   and a dissenter's review. The blind comparison could run both.
2. **The agent's cap.** One council between the user's messages to
   begin with. A daily allowance may fit better once there is data.
3. **How much the snapshot copies.** Untracked files are copied and
   ignored ones aren't, so a seat that builds installs dependencies
   first. Whether to link `node_modules` in, as borrowed worktrees do,
   waits for the first seat that needs it.
4. **Whether full power stays the default**, after the read-only
   comparison.
5. **A cap on tokens as well as time**, and whether a seat can be
   dropped or the limit extended mid-run. The chair's summary asked for
   all three; the first version has the time limit, Finish now and
   Stop.
6. **Fresh eyes from another lab.** It is whichever login does the
   runner's small jobs today, because that is what `Models.generate`
   can call, so it may share a lab with a seat. A lab that isn't
   sitting would be better.
7. **Who runs the measurement when a seat can't.** In the real run the
   first measurement was lost because the seat running it couldn't
   start a command. The runner could run the script itself, as it
   already writes it and reads its output, but then nothing checks the
   script before it runs outside a sandbox.
8. **Whether the script needs its own stage.** Writing it took longer
   than anything else in the first real runs (4 minutes of 12). Since
   19 Dec a seat is asked to write it in round 1, under its Measurement
   heading, and the stage is skipped when it did (a 6-minute run). The
   stage is still there for a seat that wrote none and for a script the
   picker wants changed. Whether to drop it, and have the picker choose
   only from scripts that exist, waits on more runs.
