---
name: Cheaper research subagents
icon: 🪶
description: Use smaller, faster models for read-only research subagents, keep your top model for the hard work, and on Fable plan and review while Opus builds.
by: Mike
when: In every thread
color: #4f7fa8
---

## About

When an agent fans out several helper subagents to search a codebase, fetch docs
or scan logs, those helpers usually inherit the main thread's strongest model by
default. Across a busy week, read-only subagents can quietly use up a huge share
of your weekly quota on work that never needed top-tier reasoning.

With this on, agents pick a smaller, faster model for read-only research,
exploration, web fetching and log or archive lookups, while keeping your main
top model on subagents that write non-trivial code, debug tricky failures, audit
security, review diffs or make architectural calls.

When the thread itself runs on Fable, the dearest tier, Fable stops doing the
building. It plans, makes the design calls and reviews what comes back, while
subagents that write or change code run on Opus. Fable reads their diffs before
calling the work done. On Opus or any other main model nothing changes.

If you ask for a specific model, agents follow your pick: "Fable, you build
this" means Fable builds. If that model is unavailable, they ask before using
another one.

## What it sets up

- Habit: Adds one short instruction to every thread while switched on
- Safe: Creates no schedules or files and never edits your CLAUDE.md or AGENTS.md; switch off to stop at once

## Example

You: Before we refactor billing, map out every file that touches invoices, webhooks and retry queues.

I'll fan out three read-only search subagents on a faster model (Sonnet) to map invoices, webhooks and retry queues in parallel, then handle the refactor plan here on the main model.

Card: Mapped billing touchpoints across 14 files
Options: Thanks

## Example 2

You: Spawn a subagent to audit our OAuth callback and session cookie handling for security flaws and write regression tests.

Security audits and writing regression tests need full reasoning, so I'm keeping the subagent on the main top model rather than downgrading it.

Card: Auth audit found 2 edge cases with tests added
Options: Thanks

## Example 3

You: Check what changed in the last three releases of our PDF library and look up whether the streaming API is still experimental.

I'll send a quick read-only lookup subagent on Haiku to check the release notes and docs, and bring back the short answer here.

Card: Streaming API is stable since v4.2
Options: Thanks

## Example 4

Title: Fable plans, Opus builds

You: Add CSV export to the reports page, with tests.

I'm on Fable, so I'll plan this and hand the build to Opus. Plan: a `toCsv` helper beside the report table, an Export button in the toolbar, and tests for quoting commas and empty rows. An Opus subagent is writing it now.

The diff is back. I reviewed it: the helper missed quotes inside cells, so I sent it back to the same subagent with that case, and the second pass handles it. Tests pass.

Card: CSV export added to reports, reviewed and tested
Options: Thanks

## Habit

Choose the model separately for each subagent.

- A user's choice of model or tier is binding: “use the top model” keeps it even for a trivial lookup, and a named model wins even for complex work. If it's unavailable, ask before substituting.
- Without a user choice, a tool that only inherits must keep the main model.
- If you are Fable, you plan, make the design calls and review every diff before calling it done; subagents that write, fix or change code run on Opus. On any other main model, keep it for coding, debugging, security audits, diff reviews and architecture decisions.
- Only when the choice is open and the tool allows it, pick a smaller, faster model for read-only research, codebase exploration, web fetching, log or archive lookups.
