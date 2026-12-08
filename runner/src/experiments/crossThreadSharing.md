---
id: crossThreadSharing
name: Cross-thread sharing
title: Share relevant context between active threads automatically
added: 2026-12-06
on: false
reminder: 3f9f6146
---

## What it does

Shares relevant context between overlapping threads automatically in two complementary ways, without waking snoozed or archived threads:

- **Turn-start sibling briefs (zero LLM calls):** When a fresh thread sends its first message, a status-stratified local matcher ranks recent threads from the last 72 hours (reserving slots for live running and inbox threads ahead of deduplicated snoozed and archived runs) and prepends up to 3 matching thread summaries as informational context. Because it runs on the first message rather than the system prompt, warm-start spares keep identical system prompts.
- **Librarian cross-thread relays (Haiku shortlist + Opus second opinion):** After a Librarian look, a small-model pass checks status-stratified candidate siblings for concrete overlaps (duplicate work already solved elsewhere, parallel edits to the same feature, or a fix that settles an open triage thread), and an Opus gate verifies each proposed relay before anything is delivered. Delivery obeys live target status: running threads are steered mid-turn; idle inbox threads whose work was settled elsewhere receive a verification message so they can auto-archive; other idle inbox updates queue a passive note delivered on the thread's next message (zero unsolicited turns) plus a transcript note; snoozed and archived threads are never pushed to and only act as read-only context sources. Permission ceilings, private folders, outside-tainted threads, parent/child threads, cooldowns and reverse ping-pong guards are enforced before every lookup and delivery.

## Lives in

`runner/src/cross-thread.ts` (status-stratified local ranker, prompts, parsers, dedupe and anti-ping-pong guards, and message formatters), `lookCrossThread` and `relayed` persistence in `runner/src/librarian.ts`, `threadStatus`, `mayShareThreads`, `deliverCrossThreadRelay`, `takeTurnStartSiblings`, `takeSiblingNotes`, `toldSiblingNotes` and the `sendWithInstructionsNews`/`settlePresses`/`retellPressesFrom` hooks in `runner/src/runner.ts`, `siblingsTold`, `siblingNotes`, `lastMikeSeq` and `wasPrivate` on `ThreadRecord` in `runner/src/store.ts`, the `experimentOn(cfg.home, 'crossThreadSharing')` switches in `runner/src/main.ts`, and `runner/test/unit/cross-thread.test.ts`.

## Taking it out

Delete `runner/src/cross-thread.ts`, `runner/test/unit/cross-thread.test.ts` and this file, remove `lookCrossThread` and `relayed` from `runner/src/librarian.ts`, remove `crossThreadOn`, `threadStatus`, `mayShareThreads`, `deliverCrossThreadRelay`, `takeTurnStartSiblings`, `takeSiblingNotes`, `toldSiblingNotes` and the `lastMikeSeq`/`wasPrivate` lines from `runner/src/runner.ts`, remove `siblingsTold`, `siblingNotes`, `lastMikeSeq` and `wasPrivate` from `runner/src/store.ts`, remove the `crossThreadSharing` switches in `runner/src/main.ts`, remove its sentence from `docs/on-your-mac.md`, and run `npm run experiment-docs`.
