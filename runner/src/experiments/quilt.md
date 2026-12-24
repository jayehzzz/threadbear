---
id: quilt
name: The quilt
title: A quilt that gains a square for things like your 1,000th thread
added: 2026-12-22
on: false
reminder: 514bceb9
---

## What it does

Threadbear keeps a quilt for you, with 16 squares to earn: your 100th thread, a thread every day for a month, one started at 3 am, and so on. A big thread count gets a party in the window, with the square sewn on, confetti and a video or picture you can share. The rest get a quiet note. A quilt button shows on the left bar when there's a new square and goes once you've looked. Find it any time in ⌘K. Squares are yours for good, even if you delete threads. Mac, Windows and Linux app only.

## Lives in

`quilt.ts` and `quilt-scan.ts` in runner/src, and `quilt.rs` in both desktop/core/src and desktop/gpui/src. What's earned is kept in `quilt.json` in the runner's folder, and leaves the computer only if you share a picture. See docs/protocol/quilt.md.

## Taking it out

Turn this switch off. To take the code out, delete those files, their wiring in main.ts and the desktop shell, the left bar's quilt button and the ⌘K page. `quilt.json` can be deleted.
