# Login pools: the protocol as implemented, and what the model found

Model: `spec/login-pools.qnt` (Quint 0.35). Two modules that share no state:
`LoginPools` (one runner choosing logins, failing over, waiting for room) and
`LoginShare` (the main Mac sealing its Claude logins to another runner R).
Paths are under `runner/src/` unless they say otherwise. Line numbers are at
commit 78cbf0b3e.

## 1. State and where it lives

| State | Where | Survives a restart |
|---|---|---|
| A login's store block: `blocked`, `blockedUntil` | UsageStore live record, `usage.json` (usage.ts:256-302, saved at 548) | yes |
| A login's windows (room, reset) | live record from turns, Token Stats `limits.json` baseline, other runners' shared readings, merged per window, newest wins (usage.ts:366-425) | yes |
| `ranDry` (until when a turn ran it dry), `dryRoom` (its room then), `readBack`, `dryEmail` | `Runner` maps (runner.ts:1081-1091) | **no** |
| A thread's login, pool, `waitingForRoom` {until, accountId} | `thread.json` (`rec`) | yes |
| A thread's live CLI session (and the token it was spawned with) | `st.rt.session`, released when idle (runner/clis.ts:13-58, idle 30 min) | no (CLIs end) |
| Which logins exist on this runner (a shared one is a sealed folder) | the accounts scan; applyShared rewrites R's folders (login-share.ts:415-489) | yes |
| LoginSharer row per runner: on, state, digest, tried | the main Mac's saved file (login-share.ts:599-799) | yes |
| R's command intake: `taking`, `retryTake`, `retryFinish` | CommandIntake, in memory (command-intake.ts) | no |
| Relay commands: pending, taken (attempt), done, failed | Convex (convex/sync.ts:3577-3600) | yes |

## 2. Transitions

### Choosing a login per turn
- `pickLogin` / `pickInPool` (pools.ts:195-245): the first pool login that is
  `loginOk` (pools.ts:161-165: not blocked, signed out or plan-ended, room
  unknown or at least MIN_ROOM_PERCENT).
- `beforeTurn` (runner.ts:4895-4924): a pool thread whose login isn't OK, isn't
  listed, or left the pool moves via `nextLogin` (pools.ts:246-286: same
  provider first, then other providers in pool order). If nothing is better,
  "the turn starts where it is" (runner.ts:4897-4898). A pinned thread (no
  pool) never moves.
- `deliver` (runner.ts:3248-3410): with a live session the turn goes into that
  CLI as it is. Only with no session does it look the account up and throw
  "Account X isn't available on this Mac" (3408-3410).

### A turn's reading
- The `limits` output (runner.ts:3819-3860) feeds `UsageStore.record`.
  - A rejected reading sets `blocked`.
  - `blockedUntil` comes from a window at its limit with a reset (usage.ts:279-288), else from `reading.blockedUntil`, else nothing.
  - While `ranDry` is in the future the store keeps the block, whatever the turn reads (runner.ts:3849).
- Claude's reading comes from rate_limit_event (adapters/claude/normalize.ts:621-647). A window needs a known `rateLimitType` (580-589) and a numeric `utilization` (593). `sdk.d.ts` types `utilization` as optional and lists a `rateLimitType` of `overage` that the map doesn't have. A rejected event without a usable window becomes `{ windows: [], blocked: true }`, and its `resetsAt` is dropped.

### A turn hitting its limit (pool thread)
- `onUsageLimit` (runner/pools.ts:338-388) runs `markRanDry` (430-467):
  - `ranDry = blockedUntil(...)` (pools.ts:365-377): the reset of a window at its limit, else the reset named in the error, else now + 30 min.
  - `dryRoom` is the room it had (0 if it was already blocked).
  - It writes the store block, but returns early **if the store already reads blocked** (453).
- Then `nextLogin`. If another login is found: `moveLogin` (474-513), then a carry-on turn (629-643). If not: `roomWait` (pools.ts:287-318: the earliest `backAt` in the pool plus 1 minute, else 30 minutes), then `startWait` (568-580).
- A pinned thread instead runs `waitForOwnLogin` (519-534): it waits until `backAt` or `blockedUntil`, and never calls `markRanDry`.

### Room coming back
- `armRoomTimer` (runner/pools.ts:691-721) runs `endWait` (586-624). The timer is woken by store block ends and window resets (usage.ts:478-506) and by `sendAccounts` (runner.ts:1588).
  - A pool thread goes to `earlyLogin` (652-670) or stays; moves if its login is still not OK; or waits again.
  - A pinned thread waits again while its own login is not OK.
- `ownLoginBack` (677-685): a thread waiting on a login that `readBack` marked carries on there early.

### Limit recheck
- Only for providers that implement `readLimits`: Codex and ACP (Grok, Gemini). Claude has none (limit-recheck.ts:168-254).
- The reading goes to `recordReading` (runner.ts:1452-1485). It lifts `ranDry`/`dryRoom`, and sets `readBack`, only when the reading is not blocked, has room, and has **more room than `dryRoom`**. With no `dryRoom` (`was === undefined`), any room counts.

### Restart
- In-memory state is gone: `ranDry`, `dryRoom`, `readBack`, CLIs.
- `usage.json` and `thread.json` are kept.
- A turn that was running gets a carry-on (runner/stopped-work.ts:74-100).

### Shared login removed on R
- `applyShared` deletes the folder (login-share.ts:340-347, 478-487), then the accounts are rescanned.
- `renewTokens` (runner.ts:1569-1584) restarts sessions only for logins **still listed**.
- Idle release (30 min after the last turn) is the only thing that ends a live CLI on a login that is gone.

### LoginSharer (main Mac) and R's intake
- **When a send happens.** `check` (login-share.ts:659-674) runs on accounts changing (main.ts:2011) and every 10 minutes (`RECHECK_MS`, login-share.ts:42). `retry` resends when `state != ok` or `digest != current`.
- **One send at a time.** `send` (705-725) runs one send, with one more queued behind it.
- **What a send is.** `sendOnce` (727-799) sets `tried`, then `sealKey`, then `share`.
  - Each call is `relay.command` with `CALL_MS` 30 s (relay.ts:103).
  - "hasn't answered yet" sets state `waiting` (795).
  - `finish` (732-746) records the result. An ok off-send deletes the row (739). A row flipped meanwhile is left to the next send.
- **R taking commands.** `takeAndRun` (sync.ts:5911-5945) handles each command.
  - If a take commits in Convex but its answer is lost, `takeFailed` puts it in `retryTake` with the same attempt (command-intake.ts:135-147).
  - The next heartbeat (`HEARTBEAT_MS` 60 s, sync.ts:73) retries it. Convex answers true again for the same attempt (convex/sync.ts:3595-3600).
  - Ordering behind an earlier failed take exists only for commands with a `threadId` (`hasEarlierRetryTake`, sync.ts:5917). Login-share commands have none.
- **R applying a share.** `share` (sync.ts:6345-6358) refuses anything over 5 minutes old (`SHARE_STALE_MS`, 213/6350). Then `applyShared` makes R's shared folders exactly the share's list (main.ts:774-809).

## 3. Timers (real value, then model tick)

| Timer | Real | Model |
|---|---|---|
| UNKNOWN_WAIT_MS (pools.ts:15) | 30 min | 3 ticks of 10 min |
| WAIT_SLACK_MS (pools.ts:17) | 1 min | 0 |
| limit recheck | 10 min after the last | any time (over-approximation) |
| idle CLI release | 30 min | 3 ticks |
| a provider's reset | minutes to a week | 1..3 ticks ahead |
| CALL_MS (relay.ts:103) | 30 s | resolves before the next 1-minute tick |
| HEARTBEAT_MS (sync.ts:73) | 60 s | any time while the clock is within the stale window |
| SHARE_STALE_MS (sync.ts:213) | 5 min | 5 ticks |
| LoginSharer RECHECK_MS | 10 min | `Check(retry)` any time |

## 4. Faults modelled

**Pools**

- A provider's real limit is shared with everything else using that login (`UseUp`).
- Readings can be:
  - absent or late;
  - Claude's blocked-with-no-window shape;
  - a refusal while the provider's reading still shows room (the 402 case, on C).
- A turn's error message may or may not name a reset.
- The runner restarts at any step (bounded by `MAX_RESTARTS`).
- R loses the shared login at any time.
- Mike sends at any time.
- Two threads share a login and interleave readings and limit ends.

**Share**

- Lost take answers.
- 30-second timeouts.
- R restarting (intake lost).
- The switch flipped at any time.
- Logins made, renewed or removed on the main Mac at any time.

## 5. Invariants and results

`quint run --max-samples=1000 --max-steps=30` (share: 2000). "viol" is a counterexample found. All counterexamples were read step by step against the code (section 6).

| Invariant | What it says | failover | failoverPinned | failoverNoRestart | failoverFixed |
|---|---|---|---|---|---|
| inv_ClaudeBlockHasEnd | no idle Claude login sits store-blocked with no end, nothing able to lift it | viol (F1) | viol (F1) | viol (F1) | ok (also failoverFixedPooled) |
| inv_ClaudeBackAfterToldEnd | bounded liveness: a tick after both the end the runner set and the real reset, the login isn't blocked | viol (F1) | viol (F1) | viol (F1) | ok |
| inv_NoRunnerTurnOnDryLogin | no move, carry-on or turn lands on a login the runner itself ran dry and would still hold out | viol (F2) | viol (F2) | ok | ok |
| inv_NoTurnOnRemovedLogin | no turn starts on a login this runner no longer has | viol (F4) | viol (F4) | viol (F4) | ok |
| inv_FailoversPerTickBounded | limit failovers per thread per tick ≤ pool size − 1 + recheck clears that tick (no ping-pong) | ok | ok | ok | ok |
| inv_WaitMeansIdle | a waiting thread has no turn | ok | ok | ok | ok |
| inv_TurnOnOwnLogin | a turn runs on its thread's own login | ok | ok | ok | ok |

The modules:

- `failover`: both threads in the pool.
- `failoverPinned`: T2 has no pool.
- `failoverNoRestart`: like failoverPinned, but with no restarts.
- `failoverFixed`: all three FIX flags on.

All eight witnesses were reached in `failover`, `failoverPinned` and `failoverFixed`:

- LimitFailover
- CrossProviderFailover
- Waiting
- CarryOnAfterWait
- RecheckClear
- OpenEndedBlock
- RemovedWithLiveSession
- Restarted

So the fixes don't make the model vacuous. `failoverNoRestart` reaches every witness except Restarted, as it should.

| Invariant | share | shareFixed |
|---|---|---|
| inv_SettledShareMatches (row ok, digest = want, settled ⇒ R has want) | viol with `--seed=11` (F5b); default seed ok | ok |
| inv_OffClearsRunner (switched off and settled ⇒ R has nothing) | viol (F5) | ok |
| inv_NoStaleTokenWhenSettled (row ok ⇒ R holds no version the main Mac no longer shares) | viol with `--seed=11/22/33` (F5b) | ok |

All six share witnesses were reached:

- Landed
- TimedOut
- LostTake
- SwitchedOff
- Renewed
- StaleRefused

### Why these invariants

- **F1-type.** "Every block ends" is the key property: "It can't loop: each login that runs dry stays blocked until its window resets" (docs/protocol/settings.md:716-717) assumes every block has an end.
- **NoRunnerTurnOnDryLogin.** This is the `dryRoom` guard's promise (runner/pools.ts:441-447; settings.md:825-827): "a 402 while Grok still reads room doesn't send threads back to be refused".
- **NoTurnOnRemovedLogin.** Taking a login back should stop its use.
- **FailoversPerTickBounded.** This is the "can't loop" claim inside one tick.
  - Each extra failover in a tick has to be paid for by a recheck that lifted a block.
  - That is by design: a recheck reading more room than the refusal had is "back".

## 6. Findings

### F1. A Claude block can outlive its reset forever (real bug, medium)

Steps (`failover`, inv_ClaudeBackAfterToldEnd; no restart is needed, as failoverNoRestart shows):

1. A turn on A2 gets a rejected rate_limit_event with no usable window.
   - Normalize gives `{windows: [], blocked: true}`, and `resetsAt` is dropped (normalize.ts:631-646).
   - The store records `blocked` with no `blockedUntil` (usage.ts:282-287).
2. The turn ends on the limit. `markRanDry` sees the store already blocked and returns at runner/pools.ts:453, so the 30-minute or message-named end never reaches the store.
   - `ranDry` (in memory) does get an end.
3. The real reset passes and `ranDry` expires. `compute` still reads blocked: `live.blocked && blockedUntil === undefined` (usage.ts:390).
4. Nothing can lift it:
   - Claude has no recheck.
   - Token Stats and shared readings never clear `live.blocked`.
   - Pools skip the login, so no turn ever lands on it to bring an "allowed" reading.
   - A pinned thread waits 30 minutes, `endWait` finds its login still blocked, and it waits again, for ever, until Mike sends.

Which events trigger it:

- `rateLimitType: "overage"`, a type in sdk.d.ts that RATE_LIMIT_WINDOWS lacks;
- any rejected event without `utilization`, which sdk.d.ts makes optional;
- a future window name.

The fix is now in the worktree (uncommitted), and `FIX_OPEN_BLOCK` models it as written:

- normalize returns `blockedUntil: resetsAt*1000` when blocked with no window at its limit.
- The `limits` handler passes it on when it is ahead. While the login is dry, the handler records `ranDry` as the end even for a blocked reading, which used to wipe the end.
- `markRanDry` returns early only when the store's block has an end still ahead (`UsageStore.blockedUntil`).

A rejection with no `resetsAt` at all may never get a `markRanDry` after it:

- a pinned thread doesn't mark its login;
- a restart, or a turn that completes anyway, skips it.

So the handler gives such a block `now + UNKNOWN_WAIT_MS` on a login no limit recheck reads (Claude), the 30 minutes the docs promise. A block shared from another runner with no window end now lapses 30 minutes after its reading (usage.ts `SHARED_BLOCK_MS`). inv_ClaudeBlockHasEnd holds in `failoverFixed` and `failoverFixedPooled`.

### F2. A restart defeats the "refusing while it reads room" guard (real, low)

Steps (`failover`, inv_NoRunnerTurnOnDryLogin):

1. T1's turn on C (Codex) is refused while C's reading shows room 2. `markRanDry` sets `ranDry` and `dryRoom = 2`, the store is blocked until t3, and T1 moves to A1.
2. The runner restarts. `ranDry` and `dryRoom` are gone (runner.ts:1081-1091).
3. A limit recheck reads C at room 2 again. With `was === undefined`, `recordReading` (runner.ts:1470) lifts the block and sets `readBack`.
4. A1 runs dry. Mike's next T1 message goes through `beforeTurn`, which calls `nextLogin`, which picks C, and the turn is refused again.

The cost is one wasted turn and one handoff per restart. It contradicts settings.md:825-827. It doesn't happen without a restart (failoverNoRestart passes).

The fix, modelled as `FIX_PERSIST_DRY`: persist `ranDry`/`dryRoom` alongside `usage.json`.

### F4. A removed shared login keeps running turns through its live CLI (real, low-medium)

Steps (`failover`, inv_NoTurnOnRemovedLogin):

1. T1 is on A2, a shared login with a live session.
2. The main Mac takes A2 back, and R deletes its folder.
3. `renewTokens` skips A2 because it is no longer listed (runner.ts:1569-1584).
4. Mike sends:
   - `beforeTurn` finds nowhere better (every other login is out), so the turn starts where it is.
   - Or the thread is pinned, so it never moves.
5. `deliver` reuses the session with no account check (runner.ts:3408). The turn runs on the token Mike took back.
   - Each turn resets the 30-minute idle clock, so an active thread can go on indefinitely.

Without a session the same turn fails with "Account A2 isn't available on this Mac" instead of waiting or moving (event `failAbsent`; a UX defect, seen in failoverPinned).

The fix, modelled as `FIX_RELEASE_REMOVED`:

- On a rescan that drops a login, release its idle sessions.
- In `deliver`, drop a session whose account is gone and take the no-session path.

### F5. A stale share replay brings the logins back after switch-off (real, medium-high)

Steps (`share`, inv_OffClearsRunner):

1. The switch is on.
   - The main Mac sends key #1. R's take commits, but its answer is lost (`retryTake`).
   - The main Mac times out after 30 s and resends key #2, then share #3 {x, y}.
2. Mike switches off, which queues an off-send.
   - R takes #3, but the answer is lost again.
   - The main Mac times out, sends off-share #4 {}, and R applies it.
   - The main Mac hears ok on the off-send and deletes the row (login-share.ts:739).
3. Before or after that, R's heartbeat retries #3 with the same attempt. Convex answers true (convex/sync.ts:3597-3600).
   - #3 is under 5 minutes old (sync.ts:6350), so `applyShared` re-adds x and y.
4. The main Mac has no row, so nothing will ever send again. R keeps Mike's sealed Claude tokens until someone notices.

### F5b. Removal or renewal can be undone the same way, while the main Mac shows ok

Steps (`share`, `--seed=11`):

1. Share #2 {x} is sent. x is then removed on the main Mac.
2. #2 times out, and #3 {} is sent.
3. R takes #2 and its answer is lost. R then takes and applies #3 {}.
4. The main Mac records `ok` with digest {}.
5. The heartbeat retry applies #2 {x}.
6. R holds x's token. The main Mac's `check` sees `state ok, digest == current` and never resends.

The root cause is the same as F5: login-share commands carry no `threadId`, so `hasEarlierRetryTake` (sync.ts:5917) doesn't hold a later share behind a failed take.

Fixes (`FIX_MONOTONIC` models the first):

- R refuses a share older than the newest share it applied.
- Or key login-share commands on a per-runner pseudo-thread, so a later share waits for the retried earlier one, then wins.
- Or the main Mac checks R's reported list against its digest.

## 7. Accepted tradeoffs (by design, cited)

- **A turn starts where it is when the pool has nothing better** (runner.ts:4897-4898; settings.md:708). The model emits `startAnyway`. It isn't flagged unless the login is gone (F4).
- **A 30-minute retry when no reset is known** (pools.ts:15, 330; settings.md:711). A pool thread with every login unknown-out wakes every 30 minutes. That is bounded but recurring, and documented.
- **A recheck showing more room counts as back** (runner.ts:1470; settings.md:825). So a login can be failed over to again within the same tick. inv_FailoversPerTickBounded allows one extra failover per such clear.
- **A turn's own reading never lifts a block the runner set** (runner.ts:3849; settings.md:819-823). Only a recheck or the end can. For Claude that leaves only the end, which is what makes F1 permanent.
- **Cross-provider moves are handoffs** onto that provider's default model (settings.md:703-707). Context crosses as a handoff summary, not a resume. The model counts the moves but doesn't model context, so "loses context" isn't checked beyond that.

## 8. Found by reading, not captured by the model

- **Shared readings had the same open-ended block.** A newer blocked reading from another runner with no window end kept the login blocked (usage.ts:383-389) until this runner's own reading was newer. It now lapses 30 minutes after that reading (`SHARED_BLOCK_MS`, in the worktree, uncommitted).
- **`markRanDry` can shorten an existing block.** On the non-5-hour path it overwrites `ranDry` with a shorter end (runner/pools.ts:439; the "never shorten" comment covers only `shortLimit`).
  - The store keeps the longer end. `dryUntil` prefers `ranDry`, so `backAt` names the shorter end.
  - The result is an early wake that finds the login still blocked and waits again. Low severity.
- **The main Mac never learns R's real list after a timeout.** A timed-out send's answer arrives through R's `finishCommand`, which nobody is awaiting. Only the digest the main Mac sent counts as truth, which is why F5/F5b stay silent.
- **Left out of the model:**
  - per-model windows and `modelFallback`;
  - the Claude 5-hour message path (`claudeFiveHourLimit`);
  - SignInState refusals;
  - backups;
  - mixed pools across runners;
  - cloud tokens.

## 9. Modelling choices that over-approximate

- **The room timer** runs as its own action when dirty, not inside the event that dirtied it. This allows interleavings the real runner's single event loop would order.
- **Rechecks** may happen at any time, not 10 minutes apart. They also stand for `usage.refresh`.
- **`realOut` is tied to readings.** A login reported out really is out until `realOut`. The only lie is C's "room while refusing".
- **Share timing.** R's heartbeat retry may happen any time within the stale window. The main Mac's 30-second wait must resolve before the next 1-minute tick.
- **Ghost variables** (`gRanDry`, `gDryRoom`, `toldEnd`, `limitMoves`, `clears`, `evs`) exist only for the invariants, and never feed a guard.

## 10. Re-running and verifying

Simulation is fine on a laptop. Each run takes about 10 s:

```
quint typecheck spec/login-pools.qnt
quint run spec/login-pools.qnt --main=failover --invariant=inv_ClaudeBlockHasEnd --max-samples=1000 --max-steps=30
quint run spec/login-pools.qnt --main=share --invariant=inv_NoStaleTokenWhenSettled --max-samples=2000 --max-steps=30 --seed=11
```

Run model checking on a check host, never the M5.

- **Apalache.** It is the default backend. The ranges are constant-sized via `ahead()`, and every map has a fixed domain from init, with a "none" key (`LKEYS` holds `NOL`; `CKEYS` is `0..MAX_CMD+1`), so no get or set falls outside a domain on either side of an if. `failoverFixedPooled` is the fixed model with no pinned thread.
  - The fixed modules are the ones worth proving:
    ```
    quint verify spec/login-pools.qnt --main=failoverFixed --invariant=<inv> --max-steps=15
    quint verify spec/login-pools.qnt --main=shareFixed --invariant=<inv> --max-steps=20
    ```
  - Run the three invariants that pass everywhere on `failover` too (FailoversPerTickBounded, WaitMeansIdle, TurnOnOwnLogin).
  - Running the failing ones on `failover` and `share` gives the shortest counterexamples. F5 needs about 15 to 20 steps.
- **TLC** (`--backend=tlc`).
  - It is not feasible for `LoginPools` at MAX_T = 8. The per-step ghosts (`evs`, `limitMoves`, `clears`) and the per-login times multiply the state space.
  - Try it only after lowering MAX_T to 4 and MAX_RESTARTS to 0, or after dropping the ghosts.
  - `LoginShare` at MAX_T = 8 and MAX_CMD = 6 is plausible on a check host.
