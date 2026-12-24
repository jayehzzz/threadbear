# Shared memory / Memory Vault sync: protocol, model, findings

Model: `spec/memory-sync.qnt`. Code as of commit 78cbf0b3e (4 Dec 2026). All
line numbers are `runner/src/memory-sync.ts` unless a file is named.

## 1. The protocol as implemented

### Parties and state

| Where | What | Persisted? |
|---|---|---|
| Convex `memoryFiles` (convex/schema.ts:1611-1620) | one row per path: hash, text, `gone`, `seq`. Rows are never deleted (grep: only `memorySync.ts` touches the table), so `seq` never goes back. | yes |
| Convex `memoryOffers`, `memoryOfferCounts` (schema.ts:1625-1640) | one row per (runner, path, hash) waiting; count per runner, cap 200 | yes |
| Main Mac `memory-sync.json` `files` (:100-123) | hash of each path as last put up | saved after every batch (:474-478) |
| Main Mac `memory-offers/<runner>/<path>/<hash12>.md` | offers taken, as data | yes |
| Other runner `memory-sync.json` | `after` (cursor), `files` (main's hashes), `fileSigs` (HMAC of `(path, hash)` with the runner token, :530), `wrote` / `adopted` / `kept` / `offered` per destination file, `vaultPulled` | saved at end of each page (:535), after each offer batch (:739), at end of reconcile (:771), after the vault backfill (:424) |
| Other runner `memory-cache/<path>` | main's text | written per row, before the page's save (:524, :528) |
| Other runner login files, Codex `AGENTS.md`, vault files | what sessions load | written in reconcile (:755-756), vault ones through `applySynced` which signs what it wrote (memory-vault.ts:1260-1281) |
| In memory only | the pass's `changes` / `offers` / `writes` / `deletes` lists, `running`, `stopped` | lost on crash/stop |

### Transitions

Main Mac (owner key), every 60 s (`MEMORY_TICK_MS`, :34; timer :391-399, first 1 s after attach :373-378):
1. `putUp` scan: `scanLocal` (logins' CLAUDE.md and, until the vault has reconciled them (`foldersDone`, 22 Dec 2026), `projects/*/memory/*.md`), `globalText` while the vault writes CLAUDE.md, verified vault files (:448-457).
2. `changes`: each local file whose scrubbed hash differs from `files[p]`; each `files` key not scanned now is `gone`, except vault paths not removed through the vault (`removedThroughVault`, memory-vault.ts:1245-1250) and namespaces not scanned (:458-470).
3. Batches of <=50 files / 1 MB (:298-314); each: `await put` -> `live()` -> update `files` -> `save()` (:471-479). Any throw ends the pass in tick's catch (:433-437), and `takeOffers` is skipped.
4. `takeOffers`: unless `memory-offers/` > 20 MB, read 20 oldest, write each, then `takeMemoryOffers` (:485-506).

Convex:
- `putMemory` (convex/sync.ts:3342-3350): `runnerAuth(..., 'putMemory')` = owner only (convex/runnerAccess.ts:240; lib.ts:44-45; `mayCall` runnerAccess.ts:641-645); batch checks (:3326-3338); `putMemoryFiles` (convex/memorySync.ts:87-105): seq = highest row's seq, `++seq` per real change; unchanged hash / already gone skipped.
- `memorySince(after)` (sync.ts:3354-3365 -> memorySync.ts:111-121): one snapshot, rows `seq > after` ascending, `take(61)`, `more`, and `seq: top` (unused by the runner).
- `offerMemory` (sync.ts:3371-3393): runner keys only, acts as its own runnerId; an identical waiting row is skipped; past the cap the whole call throws `full` (rolled back).
- `memoryOffers` / `takeMemoryOffers` (sync.ts:3396-3422): owner only; delete only if the hash matches.

Other runners, each tick (:416-431):
1. vault backfill: `after = 0` in memory if vault sync is new (:418-420).
2. `pullDown` (:516-538): up to 500 pages; per row: skip `seq <= after`; gone -> rm cache file, drop `files`/`fileSigs`; else (hash checks) write cache file, `files[p]`, `fileSigs[p]`; `after = row.seq`; `save()` per page; stop when `!more || !rows.length`.
3. `reconcile` (:578-773), one `look()` per destination:
   - loop 1, path in `files` (:613-679): signed path without a valid fileSig, or cache not matching -> drop entry, re-pull (:604-624). Then per destination: `kept` -> offer each version, never write; odd -> `kept`; missing -> write; equals main -> `wrote`, `adopted` if sync hadn't written it; no `wrote` record -> `kept` + offer; changed since sync wrote -> offer, and write only if main has moved on; else write.
   - loop 2, `wrote` entries whose path main no longer has (:683-700): unchanged and not adopted -> delete; otherwise offer if changed and **forget** (`wrote`, `adopted` deleted).
   - loop 3, other local files (:703-722): offer.
   - offers (:729-746): batches; each success records `offered[file]` and saves; any failure -> rest unsent.
   - writes (:748-759): skip if the file's offer is unsent; `look()` again; only if unchanged; then write (vault: `applySynced`), record `wrote`.
   - deletes (:760-768): only if unchanged; record removed either way.
   - `after = 0` if anything was dropped; `save()` (:769-771); tick re-pulls and reconciles once more (:426-431).

Stop / handover: `stop()` sets `stopped`; every await is followed by `live()`, which throws (:382-405; main.ts:2597, 2714). Checked: there's no await without a `live()` after it before a write.

### Faults that apply

- A Convex call's answer is lost after the commit, or the call times out (15 s, sync.ts:151, 1020; "A write may already have committed", sync.ts:1023). A request that's already been sent can still reach Convex after the runner gave up on it.
- The runner is stopped for a handover (often: installed runners follow main) or killed (SIGKILL, OOM, power). The manifest is as last saved; the cache, logins and vault files are as written.
- Agents and Mike edit login and vault files at any moment, from other processes (so even inside the runner's synchronous code).
- Each mutation and query is one serializable transaction; the seq is computed inside it (so two puts can't share a seq, OCC).
- Not modelled: odd/oversize files, symlinks, two destinations per path, scrub changing sizes, the vault's heal (see section 5).

## 2. Invariants and why

| Invariant | Module | Why it matters | Result (1000-2000 x 30 sim) |
|---|---|---|---|
| `inv_SeqUnique` | ownerPut | the cursor needs one seq per change | holds |
| `inv_OwnerInSync`: main sees nothing to send => Convex has its files | ownerPut | otherwise other runners keep a version the main Mac no longer has, until that file changes again | **violated** (`put_main`, `put_noLate`, and `put_fixedLate` through a late commit); holds in `put_fixed` (what the code now does) and `put_fixedGen` |
| `inv_CursorSound`: every row at or below the saved cursor is in the saved manifest | followerPull | no change is skipped | holds; a mutation (cursor = `seq: top`) breaks it at once, so it has teeth |
| `inv_CaughtUpMeansSame` | followerPull | caught up means same files | holds |
| `inv_NoRegression` | followerPull | never an older version over a newer | holds |
| `inv_NoSilentLoss` | reconcile | a local edit is never overwritten before main has it | **violated**, only through the check-to-rename window |
| `inv_NoLossOutsideWriteWindow` | reconcile | the protocol itself never loses an edit | holds (with and without crashes) |
| `inv_PreexistingLeftAlone` | reconcile | a file there before sync is never written or deleted | holds |
| `inv_SyncWrittenNeverKept` | reconcile | `kept` is only for files there before sync ever wrote (:11-14, settings.md:335-340) | **violated**, with and without crashes |
| `inv_SyncWrittenNeverAdopted` | reconcile | `adopted` only for main's version found there, or a place already adopted | **violated**, only with a crash (after the ghost fix in section 7) |
| `inv_OnlyMainTextsWritten`, `inv_ServerMemoryOnlyFromOwner` | reconcile | trust: a runner key's text never becomes memory anywhere | hold (encode the `owner` gate) |
| `inv_NoRollback` | reconcile | sync writes only the latest version it pulled | holds; **violated** with `TAMPER` |

Every witness was violated quickly (reachable): two batches in one pass, server ahead of manifest, late request, paging, re-pull, crash between cache write and save, gone row taken, offered-then-replaced, offer refused `full`, write held for an unsent offer, edit during offer, kept, adopted, crash after write, gone-then-back.

## 3. Counterexamples

### A. The main Mac's manifest goes stale and Convex keeps a version it no longer has (real bug, low-medium)
`put_noLate`, 5 steps:
1. A file is created on the main Mac (p = v1). OwnerScan: `changes` = put p v1 (:458-463).
2. OwnerSend: `await backend.put` (:472).
3. The file is deleted (or edited back to the manifest's version) on the main Mac.
4. ServerCommits: the row for p is v1 at seq 1 (convex/memorySync.ts:98-100).
5. OwnerGivesUp: the answer is lost or the 15 s timeout fires (sync.ts:1020), or a handover `stop()` makes `live()` throw before `files[p]` is recorded (:473-478). `files[p]` stays at its old value.
Now local == `files` for every path, so no later pass sends anything (:462, :469), and Convex keeps v1 for good. Every other runner writes v1 (or keeps a file the main Mac deleted, or, for a deleted-then-restored file, keeps it deleted) until that path changes again on the main Mac. It applies to vault files too, rules included.
`put_main` finds the same through a late commit: the put the runner gave up on commits after a later one (`late`), for example across a handover. That one needs the request delayed past the next put, which is rare.
Fix, now in the code (uncommitted, see section 7): before each put, save `files[p] = 'sent'` so the next pass always sends it again. Modelled as `FIX`; `put_fixed` holds. This alone covers lost answers, timeouts, stop and crash. For late commits (`put_fixedLate` is still violated), also send a put generation, saved before sending, and have `putMemoryFiles` skip a put older than the path's last generation (a no-op put still raises it). Careful: a fresh or replaced main Mac must not restart the generation at 0 (for example, use `max(saved + 1, Date.now())`). That part is modelled as `GEN` (`put_fixedGen`, holds) and is not built.

### B. A file sync wrote becomes `kept` for good after the main Mac deletes and later re-creates it (real bug, low-medium)
`reconcile_noCrash`:
1. Sync writes main's version into the login file (`wrote = {p, h}`).
2. Here the file is edited (or deleted).
3. The main Mac deletes p (gone row). Pull drops `files[p]`.
4. Loop 2 (:683-700): the file isn't sync's version, so it's offered if there's text, then `wrote` and `adopted` are **deleted** (:697-698).
5. An agent here writes the file again (if it was deleted). The main Mac re-creates p.
6. Loop 1: no `wrote` record, text differs from main's -> "Someone's own file, there before sync": `kept = true` (:662-668). `kept` is never cleared (only set at :646, :664). From then on main's versions never reach that login file.
This contradicts "changed since sync wrote it: offered, and kept until the main Mac has a newer version, which then replaces it" (settings.md:339-340, "Shared memory"; and experiments/sharedMemory.md, "its own edit stays there until the main Mac has a newer version", a file gone since 21 Dec 2026 whose user-facing text is now docs/guide.md's "Memory"). The edit isn't lost (it's offered), but that login stops getting the file. Delete-and-re-create on the main Mac is normal for vault project files: `syncProject` removes GOALS/STATE/NOTES.md when empty or archived and writes them again later (memory-vault.ts:1011-1037), and those go out as gone (`removedThroughVault`). The crash variant (`reconcile_main`): crash between the write (:756) and the save (:771) loses `wrote`, then an edit before the next pass gives the same `kept`.
Fix: in loop 2, keep a released record (say `wrote[at] = {path, hash, gone: true}`) instead of forgetting it, and treat a file at a released place like "changed since sync wrote it" when the path comes back. Or keep a per-place "sync has written here" bit that `kept` checks.

### C. Crash between write and save marks sync's own file `adopted` (real, low)
`reconcile_main`: the file is missing, so sync writes main's version (:756). It's killed before `save()` (:771). On the next pass the file equals main's, with no `wrote` record, so it's marked `adopted` (:654). Then when the main Mac deletes the path, the file is never deleted (:695). It's forgotten (:697-698) and offered back to the main Mac as a new memory by loop 3 (:719-720), and with B it can end up `kept`. The window is short (synchronous code), so it needs a hard kill. Fix: save the manifest before the writes, with planned entries marked, or record `wrote` to disk right after each write.

### D. Check-to-rename window (real, very low; inherent)
`reconcile_main`, `inv_NoSilentLoss`: `look()` says the file is still as read (:752-754). An agent writes the file. `atomicWriteFileSync` renames over it (:756; fsutil.ts:35-56). The edit is gone and was never offered. In the trace the expectation was "missing": the agent creates the file just as sync does. The window is microseconds (longer for vault files: `applySynced` re-reads and verifies first, memory-vault.ts:1276). Deletes have the same window (:761-764). The code comment (:574-577) and settings.md:341-343 promise an edit "that lands in between waits for the next pass". They don't mention this last window. Narrowing it: rename the old file aside first, compare the moved file's hash with what was expected, and offer or restore it if it changed. That makes the race detectable, not impossible.

### E. Replaying an old cache entry (real gap in the stated boundary, low)
`reconcile_tamper`, `inv_NoRollback`. The cache HMAC covers `(path, hash)` only (:530, :540-547), and `after` isn't covered at all. Something that can write memory-sync.json + memory-cache/ but not read the token can do three things: put back an older `files[p]` with the fileSig it copied when that version was current, set `after` past every seq, and restart. Reconcile then writes the old version into the logins, and for vault paths `applySynced` signs it locally (memory-vault.ts:1277-1279). That rolls back RULES.md or CREW.md, brings back a deleted vault file, or freezes all later updates. That is exactly "a write that leaves the credential alone", which the HMAC is meant to stop (memory-sync.ts:85-88, 109-111; settings.md:293-297). An agent that reads `secrets/runner-token` can forge anyway: Full access's accepted line. Fix: sign the whole manifest (or `after` plus each entry's seq) with the token, as vault-rules.json is (vault-rules.ts readState).

## 4. Accepted tradeoffs found (not counted as bugs)

- Anything that can write a memory file on the main Mac briefs every runner, and memory sits in Convex in the clear (settings.md:356-358).
- A file too big, not plain, or there first is left alone for good (settings.md:337-338).
- Offers wait in the backend once `memory-offers/` passes 20 MB; followers' writes over edited files then wait too (settings.md:344-350; :38-43).
- Full access agents can read the runner token (settings.md:293-297).
- Session views: two runners repairing one broken view can leave it missing briefly; the session gets the brief again (memory-vault.ts:1556-1567).
- A batch split across calls: other runners may see part of a pass (for example a MEMORY.md index before its topic file) until the next page. Eventual, and not claimed otherwise.

## 5. Found by reading, not in the model

1. **A transient read error on the main Mac sends `gone` (low-medium).** For `global/` and `memory/` paths, any file `look()` can't read now (non-ENOENT stat or read error -> `odd`, :158-181), or a memory folder `readdirSync` fails on (:233-238, `continue`), drops out of `local` and goes up as gone (:464-470). Vault paths have the `removed` guard (:467); these don't. Other runners delete their copies (or, if edited, forget them, which leads into B). The next good scan re-creates them. In between, new sessions there start without that memory, or without the global CLAUDE.md. Fix: send gone only for ENOENT seen twice, or keep the vault's `removed` rule for every namespace.
2. **One refused batch blocks everything after it (low, liveness).** `putUp` throws on the first refused batch (for example `badArgs`: text over 128 KB once scrubbed, because masking can lengthen it, or a path the deployed backend doesn't accept yet, because the runner's copy of MEMORY_PATH can run ahead of it, :24-26). Every later batch and `takeOffers` (:413-415) then fail on every pass. Fix: on `refusedForGood` (sync.ts:1044), drop that file and carry on.
3. **A transient error makes a follower file `kept` for good (low).** `look()` returns `odd` on any stat/read error, and loop 1 then sets `kept` permanently (:645-648). On Windows, reading a file another process is replacing can give EBUSY/EPERM.
4. **A lost manifest turns every synced file into "there first" (low).** `readJsonSync` returns undefined on any read or parse error (fsutil.ts:70-76). The constructor then starts empty (:355-366) and saves that. Every file whose main version moved on since is then `kept` for good, the rest `adopted`. Atomic writes make corruption unlikely; a transient read error at startup is enough.
5. **The vault heal on the old runner during a handover (very low, self-healing).** The new runner's `applySynced` writes the file, then saves sigs (memory-vault.ts:1277-1279). A brief built on the draining runner in between sees an unverified file. It re-reads once, then quarantines and restores git HEAD or removes it (memory-vault.ts:1477-1500). Nothing is lost (it's backed up), and the next pass rewrites it.
6. **Views are snapshots against the vault, not against a same-user agent.** Views are content-addressed, written whole and renamed into place, 0444 (memory-vault.ts:1514-1600), so a vault write can't tear one. But a Full access agent can `chmod` and edit a view folder a running session reads topic files from. `viewMatches` only checks on reuse. Inside Full access's line.
7. **Trust boundary: holds.** `putMemory`, `memoryOffers` and `takeMemoryOffers` are owner only, and boxes have no memory calls (runnerAccess.ts:240-244, 586-630). The owner never reads `memoryFiles` back. Offers go only to `memory-offers/` (:485-506). Followers write only rows from `memoryFiles`. `propose_rule` approval is refused to every thread key (rpc-gate.ts:184-188; rule-cards.ts).

## 6. Model notes

- `ownerPut`: 2 paths, texts {0,1,2}, one file per batch, `MAXSEQ = 4`, at most one late request; `FIX` adds the `UNKNOWN` write-ahead (the code's `'sent'`); `GEN` adds generations (`MAXGEN = 6`).
- `followerPull`: 2 paths, `PAGE = 1`, `MAXSEQ = 4`; `PageArrives` combines the query and applying its row, which is equivalent because the answer is a snapshot and nothing else runs in that process meanwhile.
- `reconcile`: 1 path, 1 destination, main texts {1,2}, own texts {3,4}, `MAXV = 3` main changes, `CAP = 1`; the pull is abstracted to the path's row against the cursor (followerPull checks the cursor itself).
- Fault flags: `LATE`, `CACHE_FAULTS`, `CRASHES`, `TAMPER`; fix flags `FIX`, `GEN` (ownerPut), `KEEP_RELEASED` (reconcile). Instances: `put_main`, `put_noLate`, `put_fixed` (FIX, no late commits), `put_fixedLate` (FIX with late commits), `put_fixedGen` (FIX + GEN with late commits), `pull_main`, `pull_noFaults`, `reconcile_main`, `reconcile_noCrash`, `reconcile_keepReleased`, `reconcile_tamper`.

## 7. TLC triage (Tinker Desk run, 4 Dec)

TLC results: `put_fixed` holds (16.9 M distinct states; that run had FIX + GEN + LATE, now named `put_fixedGen`), `pull_main` holds (490 k), `reconcile_main` holds for its five invariants (18.9 M), and `put_main` violates `inv_OwnerInSync`.

**`put_main` trace (6 states) is finding A.** File 2 exists (v1). OwnerScan queues `put 2 v1` (:458-463). The file is deleted (OwnerEdit). OwnerSend sends the scan's snapshot (:472). Convex commits it (memorySync.ts:98-100). OwnerGivesUp: the answer is lost, times out, or a stop discards it at `live()` (:473). `files[2]` is still absent, so local and manifest agree: no gone is ever sent (:464-470), and Convex keeps v1.

**`reconcile_noCrash` `inv_SyncWrittenNeverAdopted` (22 states): model artifact, now fixed.**
1. Pre-existing file = main v1. Loop 1, `seen == want`, no `wrote` record: `adopted`, `wrote = h1` (:653-655).
2. An agent deletes the file. The main Mac sends gone, but after this pull.
3. Loop 1: missing, so write h1 (:649-652, :756). `adopted` stays true: :757 sets only `wrote`.
4. Pull sees the gone row. Loop 2: unchanged but adopted, so not deleted; it's forgotten (:695-698).
5. The main Mac re-creates the path as v1. Loop 1 finds `seen == want` and no record, so it marks `adopted` again (:654).

Every step is real code. But the place was adopted all along: adoption survives sync's rewrites, and an adopted file is never deleted by design (:115-117). Re-adopting the leftover changes nothing a user sees. The ghost `gBySync` (true for any sync write) was too strict.

Change: `gBySync` is now an int. 0 means not sync's write; 1 means sync wrote it while the place was adopted; 2 means sync wrote it at a place it owned. `WriteCommit` sets `if (m.adopted) 1 else 2`, and `gBadAdopt` fires only on 2. Results: `reconcile_noCrash` now holds (2000 × 30). `reconcile_main` still finds finding C (crash between write and save).

**Fix check for B:** `KEEP_RELEASED` (loop 2 keeps `wrote`/`adopted` instead of forgetting them). `reconcile_keepReleased` holds `inv_SyncWrittenNeverKept`, `inv_SyncWrittenNeverAdopted`, `inv_NoLossOutsideWriteWindow`, `inv_PreexistingLeftAlone` and `inv_OnlyMainTextsWritten` in simulation (2000 × 30). For TLC: `"tlc memory-sync.qnt reconcile_keepReleased 3600 inv_SyncWrittenNeverKept inv_SyncWrittenNeverAdopted inv_NoLossOutsideWriteWindow inv_PreexistingLeftAlone"` and `"tlc memory-sync.qnt reconcile_noCrash 3600 inv_SyncWrittenNeverAdopted"`.

### Fix proposals (runner/src/memory-sync.ts only, no API change)

**A (finding 1), putUp :471-479.** Write ahead: before `await this.backend!.put(batch)`, set `this.manifest.files[f.path] = 'sent'` (not a hash) for each file in the batch, and `this.save()`. After the answer, record the hash or delete the entry as today. On a throw, a stop or a crash, `'sent'` stays on disk. The next scan then sends the file again if it's there (:462, `'sent' !== hash`) or sends gone if it isn't (:469, the key is still there). Only `putUp` reads the owner's `files`. This is what `FIX`'s UNKNOWN does. A put that commits late, after a newer one, still needs a generation in `putMemory` (an API change); leave that as a follow-up.

**B (finding 2), loop 2 :696-699.** Keep `wrote[at]` and `adopted[at]` (only the relink branch :688-692 forgets). Each pass, loop 2 then offers edits (`seen.hash !== mine.hash`, deduplicated by `offered`) the way loop 3 did, and stops loop 3's re-offer of a leftover (`handled`). When the path comes back, loop 1 finds `mine`: the edit is offered and then replaced (:669-677). The cost is one record per deleted path per place.

### Test sketches (runner/test/unit/memory-sync.test.ts, `pair()`, `write`, `read`, `there`, `saved`)

A:
```ts
const { backend, misc, owner, other, both } = pair();
const lossy = backend.as(true, 'm5');
owner.attach({ ...lossy, put: async (f) => { await lossy.put(f); throw new Error('network'); } });
write(path.join(misc, 'tmp.md'), 'v1\n');
await owner.tick();                                   // committed, answer lost
fs.rmSync(path.join(misc, 'tmp.md'));
owner.attach(backend.as(true, 'm5'));
await both();
assert.equal(backend.files.get('memory/~-dev-me-misc/tmp.md')?.gone, true);  // fails today
assert.equal(read(path.join(there(), 'tmp.md')), undefined);
```
Add a second case with the file edited back to its earlier text instead of deleted, and a handover case: the put wrapper calls `owner.stop()` before returning, then `syncFor(m5)` takes over.

B:
```ts
const { m5, misc, there, both, owner, other } = pair();
write(path.join(misc, 'a.md'), 'v1\n'); await both();
write(path.join(there(), 'a.md'), 'v1\nedit\n'); await other.tick();   // offered, kept
fs.rmSync(path.join(misc, 'a.md')); await both();                      // gone: loop 2 forgets
write(path.join(misc, 'a.md'), 'v2\n'); await both(); await other.tick();
assert.equal(read(path.join(there(), 'a.md')), 'v2\n');                // today: still 'v1\nedit\n' (kept)
assert.ok(saved(m5, 'bruce', 'memory/~-dev-me-misc/a.md').includes('v1\nedit\n'));
```

### Built (uncommitted, 4 Dec)

Both fixes are in `runner/src/memory-sync.ts`; four tests are in `runner/test/unit/memory-sync.test.ts`.

- **A:** `putUp` marks each batch path `SENT` (`'sent'`) and calls `save()` before `await backend.put(batch)`. It records the hash, or deletes a gone entry, after the answer as before. `save()` calls `live()`, and nothing is awaited between the last `live()` and that save, so a stopped runner writes nothing. Every reader of `files` is safe with `'sent'`:
  - The scan (:462): it never equals a sha256, so the file goes again.
  - The gone check (:464-470): the key is present, so gone is sent.
  - A non-owner never sees it: `files` is local to each runner, and only hashes are put.
  - An owner that becomes a receiver drops the entry in reconcile's cache check, because no cache file matches, and pulls it again.
- **Model and code differ in one way:** the code has `FIX` without `GEN`. A put that the runner gave up on but that commits after a newer one is still possible: a request delayed past the 15 s timeout, or a stopped runner's in-flight put that lands after the next runner's (`put_fixedLate`, about 9 steps). Closing that needs a generation in `putMemory`, which is an API change.
- **B:** loop 2 keeps `wrote`/`adopted` for a file still here (`KEEP_RELEASED`). It forgets them only on a relink (as before) or when the file is missing here too (the coordinator's change, so records for paths deleted on both sides don't pile up). The deletes loop also keeps the record when the file changed after loop 2 looked (see "TLC: reconcile_keepReleased" below). Changes in behaviour:
  - Records stay only for gone paths whose file is still here: one stat per pass for each.
  - An adopted leftover isn't offered again by loop 3.
  - A file at a gone path that is edited back to sync's version is now deleted.
  - The model doesn't cover relink.
- **Tests:**
  - "a put whose answer is lost is sent again: a file deleted meanwhile goes as gone everywhere"
  - "...: a file edited back meanwhile goes up as it is now"
  - "a put answered after a handover's stop is sent again by the next runner"
  - "an edited file whose path the main Mac deletes and makes again is offered, then replaced"
  - "a file edited here just before sync deletes its gone path stays sync's: offered, then replaced"
  - Before A: 3 of 23 fail. After A: 23/23 pass. Before B: 1 of 24 fails. After B: 24/24 pass. Before the deletes-loop fix: 1 of 25 fails. After it: 25/25 pass.
  - eslint is clean on both files.

### TLC: reconcile_keepReleased (Tinker Desk, 4 Dec)

TLC ran the four invariants on the earlier version of the model. It reported a violation at depth 17 (345 k states generated). The invariant that broke is `inv_SyncWrittenNeverKept`.

**This is a real hole in the finding-2 fix, the same outcome as B by a narrower route.** The trace, against the code:
1. Sync writes v1 (1-8).
2. The main Mac deletes the path, and the pull drops it (9-10).
3. Loop 2 finds sync's unchanged file and plans its delete (11).
4. An agent edits the file during the wait before the deletes loop (12). That wait includes the awaited offers.
5. The deletes loop sees the change and skips the `rm`, but forgets `wrote`/`adopted` anyway (13-14).
6. The main Mac makes the path again (16).
7. Loop 1 finds an edited file with no record and marks it `kept` (17). It is offered once and never synced again.

The coordinator's change (forget when missing) isn't involved: the file is text at every look. The fix is in the deletes loop: `if (now.state === 'text' && now.hash !== d.expect) continue;`, which keeps the record. The next pass offers the file from loop 2, and loop 1 replaces it once the main Mac has the path again. In the model this is `DeleteStep`'s `keepRecord` under `KEEP_RELEASED`. The new test fails before this line (`'v1\nedit\n'` vs `'v2\n'`) and passes after it.

**The coordinator's forget-when-missing change makes the invariant fire in simulation, on a case it shouldn't cover:**
1. Sync wrote the file.
2. It is deleted here, and the main Mac deletes the path.
3. Loop 2 sees the file missing and forgets the record.
4. An agent creates a new file there.
5. The main Mac makes the path again, and the new file is `kept`.

That file was made after both sides deleted it, so it really was there first. The ghost `gSyncWrote` now resets when sync forgets a record while the file is missing here, or after sync deleted it itself (`Plan`, `DeleteStep`). The invariant's comment says so.

The reset doesn't hide the TLC trace: there the file is text when the record goes, so the reset doesn't apply.

Results:
- `reconcile_keepReleased` holds all five reconcile invariants in 10 x 200-sample runs each.
- `reconcile_noCrash` (old loop 2) still violates `inv_SyncWrittenNeverKept` (2 of 10 runs), so the invariant still has teeth.
- TLC also reports `reconcile_noCrash` `inv_SyncWrittenNeverAdopted` holds with the int ghost (3.23 M distinct states, complete).
- For TLC: `"tlc memory-sync.qnt reconcile_keepReleased 3600 inv_SyncWrittenNeverKept inv_SyncWrittenNeverAdopted inv_NoLossOutsideWriteWindow inv_PreexistingLeftAlone inv_OnlyMainTextsWritten"`.
