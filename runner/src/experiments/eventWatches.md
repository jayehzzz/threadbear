---
id: eventWatches
name: Event watches
title: Bring a thread back on the first matching reply, build or report
added: 2026-12-15
on: false
reminder: a4ce6bbc
---

## What it does

Ask a thread to wait for a new Slack DM (including one you send yourself), a reply in a Slack or email conversation, a GitHub Actions run to finish or another thread to report something. The first match ends the watch. Click the names in the conversation to see what counts. Right-click to change sources. Scheduled lists watches on this computer.

## Lives in

The watch_for_event tool, runner/src/event-watch.ts, runner/src/runner/event-watches.ts, runner/src/watch-sources.ts and the desktop conversation and Scheduled views. Requires the email watcher for mail and slack-read for Slack.

## Taking it out

Stop active watches, remove the tool, local desktop controls, runner hooks and this file, then regenerate the experiment docs.
