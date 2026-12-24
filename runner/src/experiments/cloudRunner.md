---
id: cloudRunner
name: Cloud runner
title: Cloud runner: one machine of your own on Fly, made from the app, that works while your Mac is off
added: 2026-12-22
on: false
reminder: c86fb8d5
---

## What it does

Adds Cloud to Runs on. Pick it and send your message as usual: the thread waits on your Mac while you sign in to Fly in the browser and say which organization pays, then starts there by itself, with its repo. Threadbear makes one Linux machine with a 10 GB disk in your Fly account, for all the threads you send there. It can use your Mac's Claude logins if you say so. A private repo asks you once to sign in to GitHub, with a code. It sleeps when nothing is running and wakes for your next message, even with your Mac off. Fly charges about 2 cents an hour while it's awake and about US$1.50 a month for the disk. Deleting it removes the machine and everything on its disk. You do that in Settings > Runners.

## Lives in

`runner/src/fly-connect.ts` (signing in to Fly) and `runner/src/cloud-runner.ts` (the `cloudRunner.*` methods), `runner/src/cloud-starts.ts` (threads waiting on the Mac to start there), wired in `runner/src/main.ts`; `runner/src/cloud-folders.ts`, `github-sign-in.ts` and `cloud-arrivals.ts` (its repo, GitHub's sign-in and taking each message once, on the machine); `desktop/gpui/src/cloud_card.rs`, `desktop/core/src/cloud.rs` and `desktop/gpui/src/settings_window/cloud.rs` (the card and settings); `convex/cloudHost.ts`, `cloudHostMachine.ts`, `cloudHostStates.ts` and `cloudFly.ts` (making and deleting the machine), `convex/cloudRunner.ts` and `cloudControl.ts` (waking it); `runner/scripts/fly-runner.sh` and `cloud-tools.sh` (what the machine runs).

## Taking it out

Delete your cloud runner first, or Fly goes on charging for it. Then delete the files above, the `cloudRunner.*` and `threads.cloudStart` methods in `main.ts` and their lines in `rpc-gate.ts`, `cloudStart` on threads (`store.ts`, `protocol.ts`), the `cloud.prepare`, `cloud.thread` and `github.signIn` calls in `convex/relay.ts` and `sync.ts`, the `cloudHosts` and `cloudIntervals` tables once they're empty, and the `cloudPlace` uses in `convex/machines.ts` and `convex/sync.ts`.
