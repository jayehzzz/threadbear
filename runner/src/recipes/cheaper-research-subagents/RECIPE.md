---
name: Cheaper research subagents
icon: 🪶
description: Use smaller, faster models for read-only research and lookup subagents while keeping your top model for coding, debugging and architecture.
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
security, review diffs or make architectural calls. If you ask for a specific
model, they follow your pick. If that model is unavailable, they ask before
using another one.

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

## Habit

Choose the model separately for each subagent.

- A user request for a model or tier is binding. “Use the top model” means keep the top model even for a trivial lookup. A named model wins even for complex work. If that choice is unavailable, ask before substituting.
- Without a user choice, a tool that only inherits must keep the main model. Keep the top model for coding, debugging, security audits, diff reviews and architecture decisions.
- Only when the user left the choice open and the tool supports it, select a smaller, faster model for read-only research, codebase exploration, web fetching, log or archive lookups.
