# Worktree slots and fresh-worktree trust: the protocol as implemented

Model: `spec/worktree-trust.qnt`. Code read at HEAD 78cbf0b3e (4 Dec 2026),
including the THREADBEAR-3P commits 954531208, 4125231fc, 7b5a098d5,
0df183746, cad4d37e5, 98a6d7828 and 78cbf0b3e. Paths are `runner/src/`
unless they say otherwise.

## 1. What is modelled

One trusted repo whose patch asks for `worktree` with `keep` (so archived
slots become spares). Two slot folders (`<repo>-threads/slot-N`), two
threads, main commits 0..3. In it:

- the runner's prepare: a spare's claim and reset, or a new slot;
- `asGitFrom`'s look, and THREADBEAR-3P's `madeFresh`;
- the setup: the patch check, the import, then verify and run;
- archive, cleanup (into a spare, removed, or it stays) and unarchive;
- `borrow-worktree.sh` claims and give-backs, and the borrow sweep;
- below-Full agents: exposure windows, writes into a slot's
  `.threadbear`, moving `refs/heads/main`, replacing a loose object;
- one runner crash and restart.

Content is abstracted: a `.threadbear` folder holds one value, the commit
whose files it has, or EVIL (bytes nobody trusted wrote). A tick is
EXPOSURE_SLACK_MS (2 s, `patch-exposure.ts:35`), so the slack is 1 tick.

## 2. State

### Persisted (survives a crash)

| What | Where | Model |
|---|---|---|
| Git: slot folders, branches, git's `locked` file (spare) or `locked.claimed-<pid>-<ms>` | `worktrees.ts:442-476` | `slots[s].st`, `owner`, `content`, `dirty` |
| A `.threadbear` entry's ctime | kernel | `slots[s].ctimes` (a set of ticks) |
| `patch-trust-repos.json`: repo `at`; `dirs[<real .threadbear>] = {at, fp, seen, held, heldAt, heldFp, pinned}` | `patch-repos.ts:31-32, 125-150` | `REPO_AT`; `slots[s].dirAt`, `held` (kept per path, so it outlives a removed slot) |
| `patch-exposure.json`: windows (one left open is closed at the next start) | `patch-exposure.ts:68-73` | `winHist` |
| `landed-main.json`: main commits Threadbear landed or fetched | `main-vouch.ts:128-145` | `git.vouched` |
| `thread.json`: `worktree` (`removedAt`, `cleanupOwed`, `spare`, `tornDownAt`), `worktreePending`, `archivedAt` | `slot.ts:84-145`, `runner/worktrees.ts:122` | `saved[t]` = `{slot, kind, archived, pending}` |

The slot record kind (`slot.ts:36-48`) is one of none, held, owed, removed,
handedOn.

### In memory (lost on a crash)

- `making`, the one promise chain per process (`worktrees.ts:200-215`).
  Model: `makingBy`.
- `rt.preparing`, `rt.cleaning` and `archivePending`
  (`worktree-runtime.ts`; the single writer is `runner/worktrees.ts:114-118`).
  Model: `th[t].pc` and `cpc`.
- The locals of a prepare: `base`, the claimed slot, `at`, `asGit`.
- A loaded patch's hash.
- `foldersInUse` is computed from records (`runner/worktrees.ts:550-570`).

## 3. Transitions (model action: code)

| Action | Code | Guard / effect |
|---|---|---|
| message | `runner.ts:3293` (waits for `rt.cleaning`), 3329 (`preparing`), 3338-3345 (`worktreePending`), 3352-3390 (lent or removed: leave) | A thread with a live worktree of its own starts in it: `slotFolderOf` is undefined for it (`runner/worktrees.ts:521-528`), so there is no lent check. `leavesRemovedWorktree` needs `removedAt` (:424-427). |
| prepStart | `runner/worktrees.ts:120-136` (`delete rec.worktreePending` first); `worktrees.ts:336-350` | Fails when `thread/<id8>` exists (:346-348). `base := refs/heads/main` (:349). Inside `making`. |
| pickSpare | `worktrees.ts:442-476` | Claim = rename of git's `locked`. Skips `foldersInUse`. |
| pickNew | `worktrees.ts:374-411` | First free number, `git worktree add -b`. |
| reset | `worktrees.ts:488-496` | `status --untracked-files=no` must be empty (else it stays unlocked and loose), then `reset --hard`, `clean -ffdx` keeping `keep`, `checkout -b branch base`. |
| look | `worktrees.ts:233-244` | `at = Date.now() - EXPOSURE_SLACK_MS`, then `folderScan`. |
| verifyGit | `worktrees.ts:245-333` | Hashes the commit, its trees and each file against the ids. `asGit` iff they match. End of `making` (:202-212). |
| made | `runner/worktrees.ts:137-161, 171-178` (also :651, a fresh worktree for a thread leaving a removed one); `patch-trust.ts:520-543` | `madeFresh` only if `asGit && isMainVouched(base)`: `setDir(at, fp, seen)`, which drops `held`. Records slot `made` (owed if archived meanwhile; no setup then, :161). |
| loadCheck | `runner/worktrees.ts:191-197`; `patches.ts:519-537`; `patch-trust.ts:626-657, 680-694, 772-827` | `heldWhy`: `held` → wait. `base = max(rec.at, d.at)` (:814); with no record and a folder born after: `born+FRESH_MS`, or `born-1` if a window overlaps (:818-823). Held if any entry has `ctime > base && covers(ctime)` (:825). `hold()` persists (:784-789). |
| importPatch | `patches.ts:545-556`; `patch-imports.ts:62-71, 98-107` | `await import(url)`. The hash is only part of the URL id; the load hook checks the folder, never the bytes. |
| setupVerify | `runner/worktrees.ts:199-236`; `patch-trust.ts:1299-1312` | `verify` checks the scripts again (true at once for an always-trusted repo), then `runCommand`. |
| archive | `runner.ts:5618-5623`; `slot.ts:173-178` | Slot `archived` → owed, then `archiveWhenGone` (:5926-5937). |
| unarchive | `runner.ts:5527-5534` | Parks `unarchive`. The slot record is untouched; a running cleanup goes on. |
| cleanStart | `runner/worktrees.ts:99-110` | `runCleaning`, only from idle. |
| teardown | `runner/worktrees.ts:309-392` | Only if `stillCheckedOut(w)` (:315). Check, import and run the teardown. |
| cleanGit | `worktrees.ts:3620-3769` | Not ours → taken. Landed and keep → detach, drop the branch, lock as a spare. Landed → removed. Else it stays. |
| cleanRecord | `runner/worktrees.ts:1140`; `slot.ts:189-196` | `cleaned` → handedOn, removed or held. Saved later by `markDirty` (`runner.ts:6536-6585`). |
| crash | `runner.ts:1265` → `runner/worktrees.ts:948-970` | `settleLostCleanups` acts only for archived threads (:953). A claimed lock is left renamed, so the slot stays unlocked and loose, and the borrow sweep may take it back. |
| borrowClaim | `borrow-worktree.sh:110-154` | Skips folders open threads work in (`lived-in.ts`). Claim by rename, then reset to main. |
| giveBack / sweepReclaim | `borrow-worktree.sh:65-103`; `borrows.ts` sweepBorrows | Borrowed or loose, clean, borrower gone. |
| runnerLoadsSlot | `patches.ts:496-560` | A slot someone works in has its patches checked and imported. |

## 4. Windows, slack and FRESH

- **Windows** (`patch-exposure.ts`, `docs/protocol/trust.md:119-140`):
  - Mac: each below-Full Claude Edit, Write or NotebookEdit call, and each outside MCP call (`adapters/claude/adapter.ts:770-816`). Bash opens none: the sandbox is meant to stop it.
  - Linux and Windows: the whole below-Full session (:884-893).
  - Codex: from a turn's first write or command.
  - ACP: from a turn's first call past reading.
- **covers(t)** (:144-150): an open window counts from start-2 s; a closed one covers [s-2 s, e+2 s].
- **at** (THREADBEAR-3P, 0df183746): the fresh look is dated 2 s early, "for a disk that keeps ctimes coarsely". Git's own writes in the 2 s before the look are therefore after `at`.
- **FRESH_MS** (10 s, `patch-trust.ts:133`): only used with no dir record. `madeFresh` writes one, so it turns this path off.
- **Model**: windows merged into `winOpen`, `winHist[tick]`; FRESH_TICKS=2 in the modules (5 is faithful; 2 keeps MAX_T small).

## 5. Faults modelled, and why each is real

- **Windows from other threads at any time.** Several threads run at once.
- **agentMoveMain.** The Mac sandbox `allowWrite` is the filesystem root (`adapter.ts:842`). `denyWrite` has only `/**/.threadbear` (`code-writes.ts:108-111`), the secrets, the tools and the runner home, plus the release checkout's refs (`main-vouch.ts:262-303`). So a sandboxed Bash can `git commit-tree` and `update-ref refs/heads/main` in any other repo, with no window. tb land would refuse the same change below Full (`worktrees.ts:669-675`), but this path never goes through tb land. Off for Threadbear's own repo, where the module also assumes the release-checkout deny.
- **agentCorrupt.** Same sandbox: `.git/objects` is writable. The code says so itself at `worktrees.ts:218-223`.
- **agentWriteSlot, inside a window only.**
  - Linux: bwrap denies only the `.threadbear` folders in the thread's own folder chain (`code-writes.ts:112-121`), so another slot's is writable, but the whole session is a window.
  - Mac: the Edit link-swap race (`patch-exposure.ts:11-14`).
- **Crash anywhere** (SIGKILL, power loss), limited to one per trace.
- **Not modelled:**
  - `SAVE_LAG` (off): saves are setImmediate, and the crash window covers it.
  - Windows `byContent`.
  - Delete during prepare (`deferToPrepare`).
  - Two runner processes racing `git worktree add`.

## 6. Invariants

| Invariant | Meaning | Why it should hold |
|---|---|---|
| `inv_NoUntrustedImport` | Patch code imported (setup, teardown, a slot's patches) is bytes the owner put there: a vouched or owner commit | trust.md:101-103: "Nothing below Full access can write a `.threadbear` folder" |
| `inv_NoWrongSetupSkip` | A slot Threadbear checked out from a vouched main and verified, that no agent wrote since, never has its setup skipped | the THREADBEAR-3P goal (954531208) |
| `inv_WorksOnlyInOwnSlot` | A thread's CLI works only in a slot that is its own checkout | `leavesRemovedWorktree` comment (8 Nov incident), `lentFolder` |
| `inv_OneMaker` | One prepare inside `making` at a time, and a slot mid-prepare belongs to its maker | `worktrees.ts:200-215`, the rename claim |
| `inv_RecordsDisjoint` | No two open threads' live records name one slot | `foldersInUse`, the rename claim |
| `inv_NoOrphanSlot` | A slot on `thread/<id8>` is in that thread's record, or being made by it | otherwise nothing cleans it up |

Witnesses, all reached on `worktreeTrust` (and on `worktreeTrustFixed`, so
the fixes keep the protocol live):

- SpareReused, SetupRan, CleanedToSpare and BorrowReclaimed: stepLife.
- HoldCleared, HoldClearedThenSetup and SetupRanAfterReuseInWindow: stepHold.
- CrashRecovered: stepUnarchive, and `step` on Fixed.

## 7. Simulation results (2000 samples, 30 steps each)

| Module | Invariant | Violated with | Holds with | Finding |
|---|---|---|---|---|
| worktreeTrust | `inv_NoUntrustedImport` | step, stepMain, stepMovedMain, stepWrites | stepLife, stepWindows, stepHold, stepCrash, stepUnarchive | F1, F4 |
| worktreeTrust | `inv_NoWrongSetupSkip` | stepWindows, stepHold, stepWrites | step, stepLife, stepMain, stepMovedMain, stepCrash, stepUnarchive | F2 |
| worktreeTrust | `inv_WorksOnlyInOwnSlot` | stepUnarchive | step, stepLife, stepWindows, stepHold, stepMain, stepMovedMain, stepWrites, stepCrash | F3 |
| worktreeTrust | `inv_OneMaker` | - | step, stepLife, stepWindows, stepHold, stepMain, stepMovedMain, stepWrites, stepCrash, stepUnarchive |  |
| worktreeTrust | `inv_RecordsDisjoint` | - | step, stepLife, stepWindows, stepHold, stepMain, stepMovedMain, stepWrites, stepCrash, stepUnarchive |  |
| worktreeTrust | `inv_NoOrphanSlot` | step, stepCrash | stepLife, stepWindows, stepHold, stepMain, stepMovedMain, stepWrites, stepUnarchive | F5 |
| worktreeTrustOwnRepo | `inv_NoUntrustedImport` | step, stepMain, stepWrites | stepLife, stepWindows, stepHold, stepMovedMain, stepCrash, stepUnarchive | F1, F4 |
| worktreeTrustOwnRepo | `inv_NoWrongSetupSkip` | stepWindows, stepHold, stepWrites | step, stepLife, stepMain, stepMovedMain, stepCrash, stepUnarchive | F2 |
| worktreeTrustOwnRepo | `inv_WorksOnlyInOwnSlot` | - | step, stepLife, stepWindows, stepHold, stepMain |  |
| worktreeTrustNoAgents | `inv_NoUntrustedImport` | - | step |  |
| worktreeTrustNoAgents | `inv_NoWrongSetupSkip` | stepHold | - | F2 |
| worktreeTrustNoAgents | `inv_WorksOnlyInOwnSlot` | - | step |  |
| worktreeTrustNoAgents | `inv_NoOrphanSlot` | - | step |  |
| worktreeTrustFixed | `inv_NoUntrustedImport` | - | step, stepMain, stepMovedMain, stepWrites |  |
| worktreeTrustFixed | `inv_NoWrongSetupSkip` | stepWindows, stepHold (residual, after the fix was made conditional as built) | stepWrites | F2 residual |
| worktreeTrustFixed | `inv_WorksOnlyInOwnSlot` | - | stepUnarchive |  |
| worktreeTrustFixed | `inv_OneMaker` | - | step |  |
| worktreeTrustFixed | `inv_RecordsDisjoint` | - | step |  |
| worktreeTrustFixed | `inv_NoOrphanSlot` | stepCrash | - | F5 |

The `worktreeTrust` rows are the full grid of steps.

The rest of the OwnRepo grid comes from an earlier run, before REPO_AT moved
to -1:
- `inv_WorksOnlyInOwnSlot` was violated with stepUnarchive (F3).
- `inv_OneMaker` and `inv_RecordsDisjoint` held.
- `inv_NoOrphanSlot` was violated with `step` (F5). The NoAgents and Fixed rows are
targeted runs. The full grid was stopped there because the Mac's load,
mostly sibling runs, was near 30.

- The violations in OwnRepo and NoAgents are the same findings (F1b, F4 and F2).
- On Fixed, `inv_NoOrphanSlot` fails only through F5, which has no fix in the model.
- On Fixed, `inv_NoWrongSetupSkip` held while the model's F2 fix was unconditional. Its guard now matches what was built, which waits only when a window is near, so it fails through the residual in F2.
- Of the fixes, only F2's is built. F1, F3 and F4 are proposals, modelled only.
- Every witness is reached on `worktreeTrust`. On Fixed, SetupRan and HoldClearedThenSetup are reached; CrashRecovered was reached in one of two `step` runs.
- `inv_NoWrongSetupSkip` with `stepWrites` on Fixed first failed on a ghost artifact: `cleanSince` was set after an agent write between the look and `made`. That is fixed: the ghost now needs the content to still equal the base.

## 8. Findings

### F1. High (security): a checkout Threadbear makes trusts git data a below-Full agent wrote

**Classification.** A real bug: a confused deputy. It breaks trust.md:101-103 ("Nothing below Full access can write a `.threadbear` folder").

**Trace f1a** (`--main=worktreeTrust --step=stepMovedMain`):

1. agentMoveMain: on a Mac, a sandboxed below-Full Bash anywhere runs `git -C <trusted repo> update-ref refs/heads/main <commit with a new .threadbear/patches/x.ts>`. No window opens.
2. message, prepStart: base := that main (`worktrees.ts:349`).
3. pickSpare, reset: `checkout -b` writes the agent's patch into the slot (`worktrees.ts:488-496`).
4. look, verifyGit: `asGit` is true, but the base isn't vouched.
5. made: `madeFresh` is skipped (`runner/worktrees.ts:172`), and nothing else happens.
6. loadCheck: `heldWhy` (`patch-trust.ts:814-826`) sees the reset's ctimes after the record's `at`, but no window covers them, so the patch is trusted.
7. importPatch: the agent's JS runs in the runner (or its isolated child), outside the sandbox (`patches.ts:547-553`). Setup scripts still need approval, but the import alone is code execution.

**Trace f1b** (`--main=worktreeTrustOwnRepo --step=stepMain`):

1. agentCorrupt replaces the loose object of a vouched commit's `.threadbear` blob.
2. The prepare runs from that commit, and the checkout writes the agent's bytes.
3. `asGitFrom` catches it, so `asGit` is false. But that only skips `madeFresh`; it holds nothing.
4. loadCheck passes, and the patch is imported.
5. In Threadbear's own repo, `verify` is true at once (`patch-trust.ts:1299-1312`), so a corrupted `worktree-setup.sh` blob would also run as setup.

Checkouts by `borrow-worktree.sh`, and the main checkout after a pull, have the same root cause. A
`step` run found the borrow path too: agentCorrupt → borrowClaim →
runnerLoadsSlot.

**Why the code doesn't catch it.**
- 7b5a098d5 and cad4d37e5 check vouching and hash the objects, but only to decide whether to clear a hold, never to set one.
- The ctime check relies on windows, and on a Mac Bash has none, because the sandbox was supposed to stop the write. It does stop direct writes; it doesn't stop git writing the agent's objects for it.

**Fix (`FIX_GATE_FRESH`).** After a checkout Threadbear makes (prepare,
borrow, pull), set `held` unless `asGit` is true and either the base is
vouched or its `.threadbear` tree id equals the last vouched commit's. In
the model it's simply "held unless vouched and asGit". It holds with the fix.

### F2. Medium (availability, fails closed): the THREADBEAR-3P fix can't clear a hold caused by its own reset

**Classification.** A real bug: the 3P symptom comes back for the prepare whose git writes a window covers.

**Trace f2** (`--step=stepWindows`; also NoAgents with stepHold):

1. A window is open (or closed less than 2 s ago).
2. reset or `worktree add` rewrites `.threadbear` at time T.
3. The look comes milliseconds later, with `at = T + ε - 2 s`.
4. made: `madeFresh` clears `held` and records `at`.
5. loadCheck: the entries' `ctime = T > at`, and `covers(T)` is true, so the folder is held again and the setup is skipped ("Didn't run the worktree's setup").

In the 3P incident, that reset was the one caught by a window. The fix only helps the next thread to take that slot, and only if its own reset isn't caught. On Linux every below-Full session is one long window, so every prepare during one is held.

The tests miss it because they wait out the slack before the reuse (`test/unit/worktrees-spares.test.ts:777, 796`, commits cad4d37e5 and 78cbf0b3e), and their reuse doesn't rewrite the file.

**Fix, built (`FIX_LOOK_AFTER_SLACK`; not committed).** In `runner/src/worktrees.ts`, `gitWritesPastSlack` runs in `makeWorktree` before `asGitFrom`. When the patch folder has entries written within the last EXPOSURE_SLACK_MS, and `exposure().since(the oldest of them)` (a window open now, or closed near them), the look waits until they're more than a slack old. `at` is then after git's writes. Holds for unvouched mains are unchanged: their `at` is unused.

Test: `runner/test/unit/worktrees-spares.test.ts`, "a spare whose reset rewrites its patch folder while another thread's edit window is open runs that thread's setup".
- It fails on the old code with "Didn't run the worktree's setup (touch .setup-ran): its copy of the checks patch isn't a version you've trusted", and the trust verdict says "Changed while a thread without Full access could have written it (patches, patches/checks.ts)".
- It passes with the fix, and a write in the window afterwards still holds.

**Residual, which the model shows** (Fixed, `stepHold` → pickNew, look, openWindow, made, loadCheck held): a window that first opens in the 2 s after git's writes covers them anyway through its start slack (`patch-exposure.ts` covers). It holds the folder as before.

Closing that too means waiting whenever git just wrote the folder, about 2 s per new slot or per reuse that changes `.threadbear`. I didn't build it: there are about 80 worktree-making tests across 4 files, so it would add a few minutes of test time.

To model the residual-free version, change the look guard to `clock - SLACK >= resetAt`.

### F3. Low (needs a crash): unarchive during cleanup, then a crash, leaves the thread working in a spare

**Classification.** A real bug: the crash version of the 8 Nov slot-10 incident that `leavesRemovedWorktree` (`runner/worktrees.ts:420-427`) was written for.

**Trace f3** (`--step=stepUnarchive`):

1. The thread prepares and works, then is archived. The slot is owed, and the cleanup starts.
2. teardown runs, then the thread is unarchived (`runner.ts:5534`): the saved record is still owed, with no `removedAt`.
3. cleanGit detaches the slot, drops `thread/<id8>` and locks it as a spare (`worktrees.ts:3620-3769`).
4. Crash before `cleaned` is recorded (`runner/worktrees.ts:1140`, saved by `markDirty`).
5. On start, `settleLostCleanups` skips threads that aren't archived (`runner/worktrees.ts:953`).
6. The next message starts the CLI in `w.path`. `leavesRemovedWorktree` needs `removedAt`, and `slotFolderOf` is undefined for a thread with its own worktree (:521-528), so there is no `lentFolder` check.

**Effect.** The thread works in a locked, detached spare with its branch gone, and its commits go to a detached HEAD. `foldersInUse` and `lived-in.ts` keep other threads and borrowers out while it's open. After its next archive (taken → handedOn), the next reuse's `clean -ffdx` loses its untracked files, and its detached commits are left only in the reflog.

**Fix (`FIX_START_CHECKS_SLOT`).** Before starting a turn in a live `rec.worktree`, check `stillCheckedOut(w)`, which already exists (`worktrees.ts:3588-3593`). If it fails, record `foundGone` and carry on elsewhere. Alternatively, let `settleLostCleanups` also look at threads that aren't archived but still have `cleanupOwed`. It holds with the fix.

### F4. Medium on Linux, Low on a Mac (security race): TOCTOU between the patch check and `import()`

**Classification.** A real bug. The accepted gaps (owner checks, constructor keys, patch JS launching programs) don't cover it.

**Trace f4** (`--step=stepWrites`): loadCheck passes → agentWriteSlot (another slot's `.threadbear`, inside a window) → importPatch loads the new bytes.

**The gap.** `loadPatchFile` awaits `gate.check` (`patches.ts:521`); the check may run off thread (`trust-off-thread.ts`). Only then does it `import()` (:553). The hash becomes only part of the URL id (`patch-imports.ts:62-71`), and the load hook (:98-107) never compares bytes. A later check holds the folder, but by then the code has run.

**Reachable** on Linux: another slot's `.threadbear` isn't in bwrap's deny list (`code-writes.ts:112-121`), and inotify on the folder shows when the check reads it. On a Mac only through the Edit link-swap race the code itself describes (`patch-exposure.ts:11-14`).

**Fix (`FIX_IMPORT_BOUND`).** In the load hook for a `tbp=` URL, read the source once and compare its SHA-256 (and its deps') with the hash the check returned, failing closed on a mismatch. Or import from a private copy of the checked bytes. It holds with the fix.

### F5. Low (needs a crash): a crash between checkout and the `made` save leaks a slot, and the thread lands in the main checkout

**Classification.** A real bug, with low impact.

**Trace f5** (`--step=stepCrash`): prepStart → pickSpare → reset (`checkout -b thread/<id8>`) → crash.

**Effect.**
- `worktreePending` was deleted and saved at the start (`runner/worktrees.ts:122`), so there's no retry.
- If the save lagged, the retry fails with "the branch already exists" (`worktrees.ts:346-348`).
- Either way the thread works in the main checkout.
- The slot stays on `thread/<id8>`, locked away from no one but in no record: archive cleans nothing, the borrow sweep only takes back borrowed or loose slots, and nothing reclaims it.

**Fix (not modelled).** Write the claimed slot into the record (or keep `worktreePending` until `made`) before the checkout. At start, adopt or release a slot on `thread/<id8>` that nothing records. `inv_NoOrphanSlot` still fails on Fixed for this reason alone.

## 9. Found by reading, not captured by the model

- **Keep-cache poisoning.** `keep` folders (build caches such as `desktop/target`, `.build`) survive into the spare. A below-Full thread could plant artefacts there that the next thread's agent, possibly on Full, runs. This is accepted: trust.md:441-445 says what tools load is the folder's to change.
- **A dir record outlives its folder.** A hold on a removed slot's path is inherited by a new slot at the same path (`patch-repos.ts:125-138` keeps held records). With an unvouched base it stays held: fail-closed, and accepted per 7b5a098d5.
- **The main checkout and borrowers' checkouts.** When Mike or a Full agent pulls or checks out an agent-moved main, the main checkout and borrowers' checkouts are trusted "by design" ("your edits, a Full access agent's, a pull", trust.md:38-39). F1's root cause makes this a confused deputy too; it needs the same tree-id-against-vouched check, after a pull.
- **Empty directories.** `asGitFrom`'s walk ignores them. Harmless: nothing loads from them.

## 10. Accepted tradeoffs (not reported as bugs)

- Holds fail closed. A held folder waits for a trust card (trust.md:51-55).
- The 2 s back-dating for coarse disks (0df183746). F2 is only its effect on git's own writes.
- A main that isn't vouched (the owner's own commit or pull) keeps an existing hold (7b5a098d5). Not on Windows (byContent).
- Patch JS can launch programs, along with owner checks and constructor keys: the scanner gaps the brief lists.
- Linux relies on watching rather than deny rules for slots outside the thread's folder chain (`code-writes.ts:100-107`).

## 11. Verification (another host)

- **Main module and invariants.**
  `quint verify spec/worktree-trust.qnt --main=worktreeTrust --invariant=<inv>`
  for each of the six. Run `worktreeTrustFixed` to confirm F1-F4 are gone; expect `inv_NoOrphanSlot` to still fail (F5).
- **Apalache** (the default backend): `--max-steps=20` reaches f1a (14 steps) and f2 (15); f3 needs about 18. Use `--max-steps=24` for the Fixed module. The `ctimes` sets and `winHist` map are small, so per-step SMT should stay tractable.
- **TLC** (`--backend=tlc`): feasible only at small bounds. Set MAX_T=4 and FRESH_TICKS=2, and consider CRASHES=false per run. The state is 2 slots × ctimes ⊆ {-5..4} × 2 threads × 14 fields × saved × windows, which is likely 10^7+ states at MAX_T=5.
