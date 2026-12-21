---
id: sharedMemory
name: Shared memory
title: Shared memory: the main Mac's global CLAUDE.md and memory folders reach every runner
added: 2026-11-17
on: false
reminder: e2e04ffa
---

## What it does

A thread on your main Mac knows you mostly from what Claude Code loads before your first message: your global `CLAUDE.md`, and the memory folder of the project it's in (`MEMORY.md` and the notes agents save as they learn things). Without this, those stay on the main Mac, so a thread on another runner starts knowing nothing about you. With it on, the main Mac puts them up to your backend every minute, and each other runner you've switched on copies them into its own Claude logins (and the global file into Codex's `AGENTS.md`), under its own home folder: `~/dev/me/misc`'s memory on the main Mac becomes `~/dev/me/misc`'s on the other runner too. Only folders under your home folder go, not `~/Library`. A file that was on the other runner before sync wrote it is left alone. When an agent on another runner saves a memory, or changes one the main Mac sent, it's sent back as an offer, not written into the main Mac's memory (its own edit stays there until the main Mac has a newer version): offers land in `memory-offers/<runner>/` in the main Mac's data dir, for you or a scheduled job to fold in or drop. Another runner's key can't change what the main Mac's agents read. Secret values the runner knows of are masked before anything goes up. Turn it on on every runner (`"experiments": { "sharedMemory": true }` in runner.json): the main Mac to put its files up, the others to take them.

Which computers get it is the main Mac's choice, one at a time: each other runner's card in Settings > Runners has Get this Mac's memory (or `tb runner memory <runnerId> on` on the main Mac), off until you switch it on, and a runner gets your memory only while it's on, whatever its own experiments say. The one switch covers these files and the memory vault's. Switched off, that runner removes the copy sync wrote (a file changed there since, or there before sync, stays); one you've never chosen keeps what it already has until you press Remove its copy on its card, which switches it off without ever switching it on. With this and the memory vault both off on the main Mac, the runners you had chosen stay listed so they can still be switched off. If your other runners were syncing before 16 Dec 2026 (backend API 144), they stop until you switch each one on.

## Lives in

`runner/src/memory-sync.ts` (scanning, writing down, offers, the minute timer), `memoryBackend` and the attach in `runner/src/sync.ts`'s heartbeat, its construction in `runner/src/main.ts`. In the backend: `convex/memorySync.ts`, the `memoryFiles`, `memoryOffers` and `memoryOfferCounts` tables in `convex/schema.ts`, and `putMemory`, `memorySince`, `offerMemory`, `memoryOffers` and `takeMemoryOffers` in `convex/sync.ts` (API 84). The runner keeps `memory-sync.json` and `memory-cache/` in its data dir.

The switch for which runners get it (API 144): `runner/src/memory-access.ts` (`runners.memoryAccess` and `runners.setMemoryAccess` in `runner/src/main.ts`, refused to threads in `runner/src/rpc-gate.ts`), `tb runner memory` in `runner/src/runner-keys.ts`, the `off` and never-chosen cases in `MemorySync.tick` (`removeCopy`), `memoryAccess` on the `runners` table, `setRunnerMemoryAccess` and `listRunnerMemoryAccess` in `convex/sync.ts`, and the Memory section of a runner's card in `desktop/core/src/memory_access.rs` and `desktop/gpui/src/runners_panel.rs`. It is what stays when this and the memory vault become standard.

## Taking it out

Delete `runner/src/memory-sync.ts` and its test, `memory` in `ConvexSync`'s deps, `memoryBackend` and its attach line in `runner/src/sync.ts`, and `memorySync` in `runner/src/main.ts`. In the backend, delete `convex/memorySync.ts`, the five functions in `convex/sync.ts` and their rows in `ACCESS` (`convex/runnerAccess.ts`) and in docs/protocol.md's table, then the three tables once they're empty. Files sync wrote on other runners stay where they are, unless you switch each runner off first (Get this Mac's memory) and let it remove them.

The switch goes only when the memory vault's sync has gone too: `runner/src/memory-access.ts` with its two methods in `runner/src/main.ts` and its line in `runner/src/rpc-gate.ts`, `memory` in `runner/src/runner-keys.ts`, `desktop/core/src/memory_access.rs` and the Memory section in `desktop/gpui/src/runners_panel.rs`, its scenario in `features/runners.feature`, and in the backend `setRunnerMemoryAccess`, `listRunnerMemoryAccess`, their `ACCESS` rows and `memoryAccess` on the `runners` table.
