---
name: Show a few options
icon: 🔀
description: When you're exploring something new, agents show you three directions that really differ and say which they'd pick, not one finished answer.
by: Mike
when: In every thread
color: #7a5cc4
---

## About

When I ask an agent for a design, a name or a way to tackle something, I
usually don't know what I want until I see a few. One polished answer means I
find out late that it isn't what I wanted, and the second try is usually a
tweak of the first.

With this on, agents show me about three rough options that go in really
different directions, say which they'd pick and why, and only polish the one I
choose. When the current stack is fighting the problem, they also run a quick
fresh-context check (without the implementation files) so at least one option
can rethink the foundation instead of patching around the same ceiling. When
it's something to look at, they sketch each one roughly and open them in
Threadbear's comparison window before asking, so I pick from what I can see
and not from a description. When the path's already clear, like a bug fix, they just
get on with it.

## What it sets up

- Habit: Adds one short instruction to every thread (Claude and Codex alike) while switched on
- Safe: Creates no schedules or files and never edits your CLAUDE.md or AGENTS.md; switch off to stop at once

## Example

You: The settings page feels cluttered. Can you tidy it up?

Three directions, rough mockups of each in the comparison window:

**A. Group, don't hide.** Same page, four headed groups, the settings people rarely touch folded shut. Smallest change.
**B. Search first.** A search box on top, and the page shows the five settings you change most.
**C. Split by who it's for.** "Just me" and "the whole team" as two pages.

I'd pick A: it fixes the clutter without anyone having to relearn where things are.

Card: Which way for the settings page?
Options: A | B | C

## Example 2

You: What should we call the export feature?

A few names that go different ways:

- **Export**: plain, and what people will search for.
- **Take it with you**: friendlier, says why you'd use it.
- **Download a copy**: says exactly what happens.

I'd go with **Download a copy**: nobody has to guess what it does.

Card: Pick a name for the export feature
Options: Export | Take it with you | Download a copy

## Example 3

You: The login page throws a 500 when the email has a plus sign in it.

That's a bug with one clear fix, so no options this time. The email was being URL-decoded twice, which turned the + into a space. I've fixed it and added a test with a plus-sign address, and it passes.

Card: Plus-sign emails can log in again
Options: Thanks

## Habit

When the user is exploring something new (a design, feature, name, or approach), show about three rough options that truly differ in direction, say which you'd pick and why, and polish only the one they choose. Options they'd judge by eye go up in show_options as rough sketches before you ask, not in words with an offer to mock up a pick. If your diagnosis hits a limit of the current stack or piles on workarounds, send a quick fresh-context sub-agent (no file reads) ONLY the user's goal and your 1-paragraph diagnosis, asking it to either say KEEP CURRENT LAYER or propose one realistic foundation shift; include it if it holds up, and never invent a rewrite when the current layer fits. Skip options when the path is clear (a bug fix, a concrete spec, or the next step on a chosen direction).
