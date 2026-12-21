---
id: council
name: Council
title: Put a design question to three labs at once
added: 2026-12-18
on: false
reminder: 81587672
---

## What it does

Type /council and a design question in any thread, or ask for a council in words ("run a council on this") and the thread's agent starts it. Up to three models from different labs each work on it alone, with their own tools, in their own throwaway copy of the thread's folder. Then one thing is measured: a chair picks it and sets the pass mark first, one model writes the script and a model from another lab runs it. The models read each other's answers with the names hidden, attack them, and hold or change their position. A fresh chair then picks one design, citing what was measured and keeping the objections that still stand. The thread sits under Running with a stage bar over the message box, on every device, showing where it's up to and what each model is doing, with Finish now, which has the chair decide on what there is so far, and Stop, which ends it with no answer (typing /council finish or /council stop does the same). It ends in Needs you with Council's answer and a card under it: Write the plan or Test the disputed point, for the thread's own agent to do next. A message you write meanwhile goes to the models as a fact. While a thread waits on you with a choice, an Ask the council button over the message box puts that choice to it. An agent may also start one on its own for a costly design decision, once between your messages. A small question took about 10 minutes when tried, and a hard one can take over an hour. It uses each lab's login, so it costs about three long turns of usage and a few short ones.

## Lives in

`runner/src/council.ts` (the record, the briefs, the rules), `runner/src/runner/council.ts` (starting and stopping its threads), `runner/src/folder-copy.ts` (the copies) and the `ask_council` tool in `runner/src/threadbear-mcp.ts`. The plan is `docs/council-plan.md`.

## Taking it out

Delete the two council files and the `council` entries in `slash-commands.ts`, `runner/commands.ts`, `runner.ts` (with `localCard`, which only a council's answer sets), `runner/worktrees.ts` (`actionsOf`), `runner/hibernation.ts`, `runner/lab-review.ts`, `main.ts`, `cli.ts`, `store.ts`, `real-copy.ts`, `runner/moves.ts`, `handover.ts` (`askCouncil`) and `threadbear-mcp.ts` (`ask_council`, `COUNCIL_LINE`). The palettes' rule for `/council` partway through a message (`desktop/core/src/slash.rs`, `SlashCommands.swift`, `SlashCommands.kt`, `shared/cases/slash-commands.json`) goes with it. `folder-copy.ts` goes too unless something else has started using it. `keptForPool` in `runner/lab-review.ts` is the council's too. A thread record's `council`, `councilOf` and `councilOwn` fields can stay: nothing reads them once the files are gone.
