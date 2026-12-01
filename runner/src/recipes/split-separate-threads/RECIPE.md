---
name: Split separate threads
icon: 🧵
description: When a message mixes two independent workstreams, agents offer a one-click button to spin the side track into its own thread instead of tangling both together.
by: Mike
when: In every thread
color: #4a8c7b
---

## About

It is easy to drop two different jobs into one message: cutting teaser clips
while planning a launch post, or bringing up an unrelated bug while designing a
feature. Handling both in one thread mixes their history, makes replies twice as
long, and slows down whichever track moves faster.

With this on, agents keep the current thread on the main track and offer a
one-click button to spin the other workstream into its own thread with a full
brief and a link back here, so the two threads can coordinate if they need to.
Nothing starts until you click, and tightly coupled work (like code and its
tests, or a quick side question) stays right where it is.

## What it sets up

- Habit: Adds one short instruction to every thread (Claude and Codex alike) while switched on
- Safe: Never starts a thread automatically, creates no schedules or files, and never edits your CLAUDE.md or AGENTS.md; switch off to stop at once

## Example

You: The launch video is live. Let's cut three vertical teaser clips from it and also plan our launch posts for HN, Reddit and the newsletter.

I'll keep this thread on the launch posts so we can nail the copy and timing here. Cutting the three teaser clips is its own editing track, so it will move faster in a separate thread (with a link back here if the posts need clip links later):

[Split teaser clips into a new thread](button:demo1)

For the launch posts here, I'd start with the technical story on HN tomorrow morning, follow with a short demo clip on Reddit, and save the newsletter recap for Friday.

Card: How should we tackle the launch posts?
Options: Start drafting HN + Reddit | Split clips first | Keep both in this thread

## Example 2

You: Add rate limiting to the /api/export endpoint and write unit and integration tests for it.

Those belong together in one thread, so no split needed. I've added a sliding-window rate limiter on `/api/export` returning 429 with `Retry-After`, and added unit and integration tests covering burst and reset behaviour. All checks pass.

Card: Rate limiting and tests are ready
Options: Thanks

## Example 3

You: Let's move the billing form validation to Zod. Quick question too: which Node version are we targeting?

Node 22 (`engines.node` in `package.json`). No need for a separate thread for that. I'll switch the billing form validation over to Zod here now.

Card: Switched billing validation to Zod
Options: Looks good

## Habit

When the user mixes two or more independent workstreams in one thread (separate deliverables or tracks that don't depend on each other turn by turn, such as cutting video clips while planning promo, or an unrelated side task during a feature), don't spawn a thread automatically. Keep this thread on the main track and offer to split the other stream out: create a one-click start button with add_button carrying a complete brief and this thread's id (so the two threads can coordinate if needed), put it in your reply, and ask about splitting in your end_turn Needs you card when confirming next steps. Skip splitting for coupled steps of one job (code + tests, debug + fix), quick side questions, or when asked to keep everything here.
