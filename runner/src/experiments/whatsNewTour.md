---
id: whatsNewTour
name: What’s new tour
title: See highlights after bringing in a release
added: 2026-12-15
on: false
reminder: fd55f84f
---

## What it does

Once your update is running, a small invitation offers a tour of the public changes your copy took. If the pictures come out after you updated, a short background thread checks which ones your copy kept and the invitation follows. You can dismiss it and watch later in Updates. The copy that publishes releases only has replay.

## Lives in

The runner supplies the highlights in `updates.tour`. The desktop app draws them in `release_tour.rs` and remembers the last invitation you opened or dismissed. See [Bringing in updates](bringing-in-updates.md) for how to record the highlights your copy took.

## Taking it out

Remove the runner’s tour check, the desktop tour and its Updates entry, and the step that records kept highlights. Remove this file and regenerate the experiment docs.
