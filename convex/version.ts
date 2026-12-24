// The backend's API version: what the runner and the phone app can expect
// from these functions. Bump it when a change adds something a client relies
// on, and change clients to cope with the old number first, since a phone
// from the App Store and an older runner can both meet a newer backend (and
// the other way round) while an update rolls out.
// docs/setup-and-updates.md section 2.3.
//
// The runner checks it against its own BACKEND_API_VERSION (runner/src/sync.ts;
// a unit test keeps the two equal) and says so when its backend is older.
//
// 1: the phone API of 27 Oct (docs/convex-backend.md section 6), plus this
//    number on sync:heartbeat and phone:me.
// 2: every message is kept, with one line per tool call (role "tool");
//    phone:messages pages through them. phone:thread is unchanged for API 1
//    phones and never returns tool rows.
// 3: presence (sync:setPresence from the runner) and each phone's
//    notification setting (phone:setNotifications): "away" phones only get
//    a push while Mike isn't at the Mac.
// 4: phone:registerDevice takes the phone's pushKey; a backend without its
//    own Apple key sends pushes through the push relay, encrypted with it.
// 5: project icons. phone:projects rows carry `icon` ({ symbol?, url?, by }),
//    the url a picture in file storage the runner uploads (sync:iconUploadUrl,
//    sync:setProjectIcon); a runner before 5 sends projects without icons.
// 6: sync:issueToken, sync:listTokens and sync:revokeToken, so the Mac app
//    pairs phones and signs browsers in through the runner (docs/protocol/moves.md,
//    "Devices") with no Convex CLI; tokens carry a kind.
// 7: sharing (docs/website.md, "Sharing"). Thread rows carry `share`
//    ({ access, slug, people? }), and share:view, share:sendCode and
//    share:verifyCode serve /s/<slug> without a phone token. A runner sends
//    `share` only to a backend of 7 or later.
// 8: sharing is a public link or nothing (specific people and their email
//    codes are gone). `share.access` can be "off", so Mike's page keeps
//    its controls; phone:share queues a "share" command; and a shared
//    thread's pictures go to file storage (sync:addShareImage), shown by
//    share:view. A runner sends `share` only to a backend of 8 or later.
// 9: schedules can live here rather than in each runner's schedules.json
//    (step 6; docs/protocol/projects.md, Schedules, "Runners"): sync:schedules,
//    sync:saveSchedule, sync:deleteSchedule, sync:adoptSchedules,
//    sync:claimSchedule, sync:releaseSchedule, sync:scheduleRan and
//    sync:requestScheduleRun. A runner moves its schedules here only from 9.
// 10: phone:quickAsk queues a "quickAsk" command: a quick ask the phone
//    answered itself, which the runner keeps as a thread with no turn run.
// 11: a runner's heartbeat can carry `icon`, an SF Symbol for its Mac
//    (sync.icon, or worked out from the model), and sync:runnersList
//    returns it. A runner sends it only to a backend of 11 or later.
// 12: Bruce's threads in the Mac app (step 6, part 2): the threadIndex
//    table (sync:setThreadIndex, sync:otherRunnersThreads), and a runner's
//    heartbeat can carry rpcUrl, how a Mac app reaches it. A runner writes
//    the index and sends rpcUrl only to a backend of 12 or later.
// 13: thread rows can carry `woke` ({ at, since? }): back from hibernating
//    by itself and not opened yet, for the phone's "Woke up". A runner
//    sends it only to a backend of 13 or later.
// 14: the phone sees end-of-turn cards: thread rows carry the open card's
//    `asks` and `asksSeq` and a finished turn's `next`, a message row can be
//    `summary` (end_turn's bullets, the turn's reply), and phone:send takes
//    `answers`. A runner sends them only to a backend of 14 or later.
// 15: thread rows can carry `needs`, `pendingReviews` and `waitingForRoom`,
//    so the phone sorts threads into the Mac's sections (Waiting: idle
//    threads a schedule will message). A runner sends them only to a
//    backend of 15 or later.
// 16: phone:search({ token, text }) finds archived threads by the words in
//    their title or last reply, past the newest 100 phone:threads gives the
//    den. Nothing changes for runners.
// 17: phone:counts says how many threads are hibernating and archived, so
//    the phone can fold those sections without loading them.
// 18: photos from the phone. phone:imageUploadUrl gives somewhere to put one,
//    phone:send and phone:create take `images` (storage ids), and the command's
//    args carry each with its URL for the runner, which fetches it;
//    sync:finishCommand deletes them. Nothing changes for an older runner
//    until a phone sends a photo, which it only does from 18.
// 19: the Pocket. phone:pocket and phone:removePocketCard for the phone,
//    sync:savePocketCard, sync:removePocketCard and sync:pocketCards for the
//    runner's `pocket` tool. Nothing else changes for older clients.
// 20: the phone's new thread pickers. Account rows carry `models` ({ id,
//    title, effortLevels?, defaultEffort? }) and `defaultEffort`, and
//    phone:create takes `effort`. A runner sends models only to a backend
//    of 20 or later; an older runner ignores an effort.
// 21: a Pocket card can have an `icon`; filing one again without keeps it.
// 22: thread rows can carry `startedBy` ({ kind, label, icon?, why? }): who
//    started it when Mike didn't, for the phone's byline. A runner sends it
//    only to a backend of 22 or later; an older phone ignores it.
// 23: threadIndex rows can carry `startedBy` too, so the Mac's sidebar shows
//    the byline on another runner's threads. A runner sends it only to a
//    backend of 23 or later.
// 24: pictures for the phone, from every thread. sync:replyImages and
//    sync:addReplyImage take the pictures in agents' replies and pinned
//    pictures, and phone:messages' `images` carries them (a pinned one with
//    `pinned`). Nothing changes for an older runner or phone, which just
//    doesn't have them.
// 25: phone:discardImage, for a photo the phone uploaded and never sent. A
//    phone only ever calls it on a best-effort basis, so on an older backend
//    the photo just stays in file storage, and an older phone never calls it.
// 26: a message row can carry `turn`, which turn it's from, and phone:messages
//    returns it, so the phone can tell a turn the CLI started itself from the
//    one before. A runner sends it only to a backend of 26 or later, and a
//    phone without it reads the rows as it always did.
// 27: stars. Thread and threadIndex rows can carry `starredAt`, a starred
//    thread that's hibernating stays in view "inbox", and phone:update takes
//    `star`. A runner sends them only to a backend of 27 or later; an older
//    phone doesn't show the section, and misses a thread that's both
//    starred and hibernating until it's updated.
// 28: thread rows can carry `links` ({ title, url, icon? }[]): the thread's
//    patch link buttons (url actions), which the phone shows and opens
//    itself. A runner sends them only to a backend of 28 or later; an older
//    phone ignores them.
// 29: watching only what changed. threadIndex rows carry `updatedMs` and a
//    gone thread's row stays a day as a `deleted` tombstone;
//    sync:otherRunnersList and sync:threadIndexSince let a runner watch the
//    other runners and only their rows changed since its last answer.
//    sync:otherRunnersThreads skips tombstones, so an older runner sees no
//    change.
// 30: fewer reads. sync:upsertProjects takes only the projects that changed
//    (and the ones gone), so a turn no longer rewrites every project; the
//    runner still sends the whole list with setProjects once after it
//    starts. phone:counts reads a viewCounts row per runner, kept by the
//    thread writes, rather than every hibernating and den thread. Nothing
//    changes for a phone or an older runner.
// 31: thread rows can carry `asked`, what Mike last said to the thread in
//    one line, which the phone shows under the title as "You: ...". A
//    runner sends it only to a backend of 31 or later; an older phone
//    ignores it and shows the thread's place as before.
// 32: threadIndex rows can carry `asked` too, so a Mac's sidebar shows
//    "You: ..." under another runner's threads. A runner sends it only to a
//    backend of 32 or later; an older app ignores it.
// 33: the first message row of a turn the agent started by itself, as a
//    sub-agent or background job finished, can carry `wokeBy` (what
//    finished), and phone:messages passes it on, so the phone marks the
//    wait as "6 min later · Mine the repo finished". A runner sends it
//    only to a backend of 33 or later; an older phone ignores it.
// 34: thread rows can carry `waitingForNetwork` ({ since }): its last turn
//    couldn't reach the API and it carries on by itself once the runner
//    can, so the phone's row says "Waiting for connection", not Failed. A
//    runner sends it only to a backend of 34 or later; an older phone
//    ignores it and shows Failed.
// 35: secrets (docs/protocol/threads.md, "Secrets"). A thread row's
//    pendingApproval can be `kind: "secret"` with the card's label, reason
//    and the runner's public key; phone:secret queues the phone's sealed
//    answer (or a decline) as a respond command, and finishCommand drops
//    the sealed answer from the row. A runner sends a secret card only to a
//    backend of 35 or later; an older phone shows the thread waiting.
// 36: an owned schedule can carry `poolId`, the pool that picks the login
//    each of its threads starts on, instead of `accountId`. A runner sends
//    it only to a backend of 36 or later; an older runner ignores it and
//    starts the thread on its folder's pool.
// 37: less database I/O (docs/convex-backend.md, "Usage and the free plan").
//    sync:upsertAccounts writes only the logins that changed; sync:heartbeat
//    can say firstSeen, so a runner that remembers what it has written
//    between starts writes it again for a deployment that's never met it;
//    phone:threadRow is a thread's row without its messages, and phone:images
//    a thread's pictures, with phone:messages' noImages. A runner uses
//    upsertAccounts only with a backend of 37 or later and ignores firstSeen
//    from none; an older phone goes on using phone:thread.
// 38: pools shared between runners (docs/protocol/settings.md, "Pools"): the
//    `pools` table, sync:pools, sync:savePools and sync:adoptPools. A runner
//    follows it only with a backend of 38 or later; before, each keeps its
//    own runner.json pools.
// 39: sync:sharedUsage, every runner's latest usage reading of each login
//    with an email, so a login signed in on several machines shows the
//    newest reading on each (docs/protocol/settings.md, Accounts, "Shared
//    readings"). A runner subscribes only with a backend of 39 or later.
// 40: projectThreads, a row per thread per project kept by the thread
//    writes, and phone:projectThreads, a project's threads newest first,
//    archived ones included, so the website's project page can list all of
//    them. The backend links the threads it already has by itself
//    (sync:linkProjects); nothing changes on the runner.
// 41: runner keys (docs/protocol/keys.md, "Runner keys"). Besides the owner
//    key (RUNNER_KEY), a key per runner (runnerKeys, sync:addRunnerKey),
//    which acts as that runnerId alone: its own heartbeat, threads,
//    messages, schedules, commands and Pocket cards, and none of the
//    owner-only functions (phone tokens, runner keys, other runners'
//    threads). The owner key does everything, as before. A runner's
//    heartbeat with the owner key marks its row byOwner, and a phone's new
//    thread goes to that runner first. Runner keys come only from a runner
//    of 41 or later (tb runner add); older runners just use the owner key.
//    A runner key's iconUploadUrl is a one-use /runner/upload URL that
//    answers as Convex's own does, so any runner's uploader works with it;
//    the owner's heartbeat can carry ownerKeyRotating, which older runners
//    ignore.
// 42: phone:update's archive takes a verdict ("worked", "didntWork" or
//    "notNeeded"), the pick from the done card's Archive menu, which the
//    runner keeps as the thread's archiveVerdict (docs/protocol/threads.md, "Who
//    archived a thread"). A phone sends it only to a backend of 42 or
//    later; an older runner ignores it and just archives.
// 43: phone:threadsAt and phone:threadsSince, a list read once and then only
//    the rows written since. Thread rows carry updatedMs. An older phone goes
//    on using phone:threads, and an older runner's writes go through the same
//    upsertThreads, which stamps them.
// 44: other runners' threads through the backend (docs/protocol/runners.md, "Other
//    runners' threads through the backend"): relay.ts, owner only, for the
//    main Mac's runner to read another runner's thread (remoteTail,
//    remoteMessages, remoteThread) and ask it to act (queueCommand,
//    commandState, remoteAccounts). Commands gain kinds `interrupt` and
//    `call` (allow-listed methods, answered in the command's `result`), and
//    a pending approval its event's `seq`. A runner older than 44 fails an
//    interrupt or a call as an unknown command, and its approvals have no
//    seq, so the main Mac's transcript has no card for them (the
//    thread still shows it needs you).
// 45: the website's rail (docs/website.md). scheduleWakes and phone:wakes, a
//    sidebar's small view of the schedules; runnerStats, phone:runnerStats,
//    phone:watchRunners, sync:runnerWatch and sync:setRunnerStats, a machine's
//    figures, written only while someone's looking; `pressure` on the
//    heartbeat; phone:schedule and a `schedule` command, for Pause and Run now.
//    A runner sends these only to a backend of 45 or later, and a runner from
//    before fails a schedule command with "unknown command".
// 46: sync:watchRunnersFromMac and sync:runnerStatsList, the Mac app's Runners
//    panel's figures through the main Mac's runner (runners.stats). Owner key
//    only.
// 47: the backend scrubs secrets from what a runner sends before storing it
//    (convex/redaction.ts), and sync:scrubStoredBatch rewrites stored rows
//    with today's rules. Nothing a client sends or reads changes shape; the
//    runner's `tb status` says the backend checks too from this version.
// 48: phone:projects reads projectHeads, a small row per project, and returns
//    goals, state, notes and folders empty; phone:project has one whole. No
//    iPhone app has ever read those four. sync:sharedUsage takes the caller's
//    runnerId and leaves its rows out of what it reads; an older runner sends
//    none and is told about everyone's, as before. sync:schedules reads only a
//    runner key's own rows. sync:schedulesSince is the table once and then only
//    the rows written since; an older runner goes on using sync:schedules.
// 49: a thread row can carry wakeNote, what a hibernating thread waits for when
//    it's more than a time ("\"Convex I/O\" finishes", "the runner updates"), for
//    the phone's and the website's rows. An older runner sends none.
// 50: a project's notes live in projectNotes, apart from its row, and
//    sync:upsertProjects takes a project without `notes` when they haven't
//    changed. A Convex write costs the whole document, and notes were most of
//    a project's, so each state update rewrote them. A runner sends `notes`
//    only to a backend of 50 or later; an older runner always sends them, as
//    before. phone:project still returns them whole.
// 51: an owned schedule can carry `check`, a shell command its runner runs
//    before each run. An older runner sends none.
// 52: full sync (docs/archive/full-convex.md step 4). eventBodies, sync:appendBodies,
//    sync:remoteBody and phone:eventBody: a tool's output, input and diffs under
//    the seq of its row, only from a runner with sync.full on. heldPictures,
//    phone:requestPicture, phone:heldPicture and a `picture` command: one tool
//    picture uploaded for a day when it's tapped. An older runner fails a picture
//    command as unknown, and an older phone never asks for any of it.
// 53: sync:sharedUsage goes by who wrote each reading. A runner key gets only
//    the owner key's readings, of the logins the owner has listed for its
//    runner (runnerLogins, sync:setRunnerLogins and sync:runnerLogins, owner
//    key only), with no runnerId, marked `byOwnerKey`; nobody gets a runner
//    key's readings, the owner included. A runner key's account readings are
//    stored read no later than now. sync:pools gives a runner key no member
//    named by another runner's id. An older runner takes the rows it's given
//    as before.
// 54: a runner key's archived threads stay in threadIndex (within its cap,
//    archived rows giving way first), so the main Mac's Archived list has
//    other machines' archived threads and can open and unarchive them
//    (docs/protocol/runners.md, "Other runners' threads"). A runner sends the
//    archived rows an older backend dropped once, on first hearing 54.
// 55: an owned schedule can carry `checkTimeoutSecs`, how long its check may
//    take (60 s without). An older runner sends none.
// 56: runners have an order Mike sets on the phone (runnerOrder,
//    phone:setRunnerOrder). phone:runners lists them in it, and a new thread
//    or quick ask that names no runner goes to the first one online in it
//    before falling back to the main Mac as before. An older phone gets the
//    list in that order and still sends no runner.
// 57: phone:waiting, a thread's sends its runner hasn't applied yet, and
//    phone:cancel, which takes back one still pending. An older phone
//    never asks for either.
// 58: sync:runnerOrder and sync:setRunnerOrder, the main Mac's key only:
//    the same runner order the phone sets (API 56), for the Mac's Settings >
//    Runners. An older runner sends the Mac no order, and its Settings list
//    the runners as before.
// 59: reply buttons (docs/protocol/events.md, "Reply buttons"). A message row can
//    carry `buttons`, the state of the buttons its text links ([title](button:<id>)),
//    which the runner sends again when one is pressed (appendMessages patches
//    just them); phone:messages returns them, and phone:press queues a `press`
//    command with { buttonId }. An older runner sends none and fails a press
//    as unknown; an older phone shows the link as text.
// 60: sync:sharedThreads, the ids of a runner's rows shared by link, which a
//    runner checks against its own threads on every start and every hour,
//    removing ones it deleted and rewriting ones it stopped sharing. And a
//    runner key can't save a schedule under an id gone from another runner
//    within the day (scheduleGone). An older runner never asks, and does
//    as before.
// 61: an open card's asks can carry `optionNotes`, what each answer does,
//    so a Mac reading another runner's thread through the relay draws the
//    card as its own runner's (rows with a line under each answer), not
//    plain buttons (Mike, 8 Nov, on a Hetzner thread). An older runner sends
//    none, and an older backend gets the asks without them.
// 62: phone:slashCommands, which asks a thread's runner for the slash
//    commands it can run (a `slashCommands` command, answered with its
//    threads.commands list), and phone:command returns that list as
//    `result`. An older runner fails it as unknown, and the phone shows no
//    palette; an older phone never asks.
// 63: relay:queueCommand takes `images` (storage ids the main Mac's runner
//    uploaded through relay:pictureUploadUrl and /relay/upload, recorded in
//    relayUploads) on a send or a create, and gives the command a URL for
//    each, as a phone's photos have; relay:discardPictures deletes ones that
//    weren't queued, and sync:pruneFiles any left after a day. A runner
//    sends pictures to another runner only from 63: an older backend would
//    drop them and send the words alone.
// 64: moving a thread to another runner (docs/protocol/moves.md, "Moving a thread
//    to another runner"; convex/moves.ts). The threadMoves table, startMove
//    and cancelMove for the main Mac, moves and each step for the move's
//    own runners, and move chunks through /runner/upload outside a runner
//    key's picture allowances. An older runner never starts one or watches
//    its moves, so a move to or from it fails when nobody answers.
// 65: relay:queueCommand's `call` takes moves.describe (to the runner that
//    has the thread) and moves.preview (to a move's target, with the
//    thread's description), for the Mac's Move sheet (threads.movePreview).
//    Both only plan. An older backend refuses them, and the sheet says so.
// 66: phone:registerDevice takes `platform: "android"`, for a phone whose
//    token is a Firebase one (apnsToken keeps its name), and devices:targets
//    carries it. A push for such a phone goes through the push relay to
//    Firebase, whatever Apple key the backend has (docs/push-relay.md). An
//    older backend refuses the argument, so an Android phone registers only
//    with a backend of 66 or later.
// 67: sync:heartbeat takes `followProblem`, a runner's own word that it can't
//    follow GitHub's main (runner/src/follow-origin.ts), and otherRunnersList
//    and otherRunnersThreads (main key only) give it back. An older
//    backend's validator refuses the field, so a runner sends it only from 67.
// 68: relay:queueCommand takes `press` ({ buttonId }) and `slashCommands`
//    for another runner's thread, as the phone sends them, and
//    relay:remoteTail and remoteMessages rows carry their `buttons`, so the
//    main Mac presses reply buttons and lists slash commands on another
//    runner's thread (docs/parity.md). A runner asks only from 68.
// 69: phone:interrupt, Stop on the phone and the website: queues an
//    `interrupt` command for the thread's runner, which runners have applied
//    since 44. An older phone has no Stop.
// 70: threads and threadIndex rows carry `recap`, the librarian's recap for
//    the recap box. A runner sends it only from 70.
// 71: an open card's asks can carry `run`, a command and the id of the Run
//    button that runs it (phone:press). A runner sends it only from 71; an
//    older phone just doesn't show it.
// 72: a message row can be `plan` (a Plan first plan in full, up to 24,000
//    characters), and phone:messages returns it, so the phone draws a plan
//    card and reads the whole plan before Go ahead. An older backend's
//    validator refuses the field, so a runner sends it only from 72 and as
//    an ordinary reply before; an older phone shows it as one too.
// 73: threads rows carry `looseEnds`, the done card's loose ends (what the
//    runner found still open: a branch, files, a thread it started, a
//    check-in, or the agent's own word), so the phone's done card lists
//    them as the Mac's does. A runner sends it only from 73.
// 74: threads and threadIndex rows carry `keywords`, the librarian's search
//    words (runner/src/keywords.ts), which a runner sends only from 74.
//    phone:search matches them too, and with `everywhere` every view's
//    threads and every message's text, so a newer phone finds a thread by a
//    word said anywhere in it. An older phone's search is as before.
// 75: a shared pool member can carry an email and a runner id and login id
//    together, when two logins of one provider on its runner share that
//    email (issue 18): that runner takes it by id, the rest by email.
//    sync:pools gives such a member to every runner key, without the ids
//    for another runner's. A runner sends the ids only from 75, as an
//    older backend hides the member from the other runners' keys.
// 76: threads rows carry `review`, another lab's review ledger from the
//    last turn's turn.completed (docs/protocol/needs-you.md, "Review by another
//    lab"), and `cardTurn`, the turn it and `looseEnds` are from, so
//    another Mac draws them as this runner's own Mac does. A plan's message
//    row can carry `planDecision` (go or revise), sent again once it's
//    resolved, and relay:remoteMessages says which rows are a Plan first
//    plan and what became of it, so another Mac draws its plan card rather
//    than folding the plan into the turn's work. A runner sends `review`,
//    `cardTurn` and `planDecision` only from 76.
// 77: an `update` command from the main Mac can change a thread's login
//    or model (with carryOn, the limit box's Continue now on), and its
//    finished command keeps the login and model that runner applied;
//    relay:remoteAccounts includes each login's usage, so the Mac switches
//    another runner's thread to one of that runner's logins with room. The
//    Mac's runner sends one only from 77; an older backend refuses it.
// 78: a message row can be a login's note (role "note"): a runner's
//    system.note that the thread's login ran out and it moved to another,
//    is waiting for room, or was told not to wait. relay:remoteTail and
//    relay:remoteMessages give them to a runner that asks (`notes: true`,
//    which a runner sends only from 78), so a thread on another machine
//    says on the Mac that it changed login; phone:thread, phone:messages,
//    phone:search and share's page leave them out. A runner sends one only
//    from 78, and keeps any it couldn't send till then.
// 79: phone:messages takes `notes: true` and then includes those rows
//    (role "note"), so the iPhone app and the website say when a thread
//    changed login, as the Mac does. Without it the page is as before, for
//    apps built earlier. phone:thread, phone:search and share's page still
//    leave them out.
// 80: phone pairing codes (Daybreak 127). sync:issuePairingCode makes a
//    one-use code, good for ten minutes, that the Mac's QR code carries in
//    place of a phone token, and tokens:claim trades it for the token from
//    the phone's own scanner. A runner pairs phones only from 80, so no
//    token goes into a QR code again.
// 81: browser sign-in codes. sync:issuePairingCode takes `kind: "browser"`,
//    and the website's sign-in link carries that one-use code (#code=) in
//    place of a browser token, which it trades with tokens:claim.
//    sync:issueToken refuses browsers too, so no reusable token goes into a
//    link again. A runner signs browsers in only from 81.
// 82: phone:projectThreads takes `runnerId` and reads that runner's project
//    alone (projectThreads' by_runner_project index): a project is (runnerId,
//    projectId), and without runnerId it gives nothing rather than every
//    runner's threads under that id (Daybreak 141). upsertThreads keeps only
//    web links (http or https with a host) on a thread's asks and links, from
//    every runner, dropping the rest (Daybreak 139). Runners send only those
//    already, so nothing changes for them.
//    phone:thread and the lists hold rows written before to the same rule
//    as they read them.
// 83: a move is bound to its preview (Daybreak 142). moves:startMove takes
//    `expect`, the digest of what the Move sheet showed, and the move's row
//    carries it; the runner it goes to takes a move only with one that
//    matches its own plan. moves:moveInfo keeps only a description's own
//    fields, typed and bounded. A runner starts moves with it from 83, and
//    an older backend refuses its startMove, so moves wait for the backend.
// 84: shared memory (memorySync.ts). sync:putMemory (owner only) puts up the
//    main Mac's global CLAUDE.md and memory files, sync:memorySince reads
//    them down by sequence number, and sync:offerMemory carries what a
//    runner key's agents saved back to the main Mac (sync:memoryOffers,
//    sync:takeMemoryOffers). Only runners with the sharedMemory experiment on
//    call any of them.
// 85: sync:takeCommand takes `attempt`, the runner's id for its take: the
//    same attempt asking again gets true, so a take whose answer was lost
//    is run rather than dropped. finishCommand changes only a taken command
//    (or one whose lease ran out), so a repeated or late finish can't
//    overwrite how one ended. A taken command no runner finished in 3 hours
//    shows as failed (lapseCommands), and its runner's late finish still
//    settles it. relay:decideRequest takes `claim` the same way, so a claim
//    whose answer was lost can carry on. A runner sends `attempt` and
//    `claim` only to a backend of 85 or later.
// 86: phone:designReviews and phone:respondReview queue a design review's
//    read and answer on the thread's runner (reviews.list, reviews.get,
//    reviews.respond), and phone:reviewImages reads a review's stills,
//    which the runner puts up only once the phone has asked for that review.
// 87: relay:picturesAtSeqs (owner only) reads the pictures pasted into
//    another runner's messages, by seq, with their URLs: what that runner
//    put up for the phone (replyImages, src "picture:N"). A user's message
//    row can carry `pictures`, how many it came with, which remoteTail and
//    remoteMessages pass on. The main Mac's runner shows them in another
//    runner's thread and answers the app's files.read for them; a runner
//    sends `pictures` and asks for them only from a backend of 87.
// 88: a threadIndex row can carry the thread's `permissionMode`, which
//    sync:threadIndexSince and sync:otherRunnersThreads pass on, so another
//    Mac's composer shows a thread's real access. A runner sends it only to
//    a backend of 88 or later.
// 89: a user's message row can carry `answers`, the open card's asks it
//    answered (each its question, `action`, and the pick, `answer`), and
//    phone:messages passes them on, so the phone draws them as the Mac
//    does: the question small, the answer as his words. A runner sends
//    `answers` only to a backend of 89 or later.
// 90: relay:queueCommand's `call` takes accounts.yearToken (the Mac's
//    Runners panel's Year-long token… for another runner's login), and an
//    accounts row can carry `loginEndsAt`, `signedOut` and `yearToken`
//    (`{ madeAt? }`), never the token. A runner sends them only to a
//    backend of 90 or later.
// 91: sync:heartbeat takes `updateFailed` ({ kind, commit, subject, error,
//    logFile }), a following runner's word that its update to main failed,
//    cut to fit from a runner key and dropped from a box's. The main key
//    reads it from sync:otherRunnersList and starts the fix thread on the
//    main Mac itself, so the following runner no longer asks for one there
//    on a card. A runner sends it only to a backend of 91 or later.
// 92: sync:removeThreads takes `runnerId`, the runner whose threads went,
//    and leaves a row that's another runner's alone, whatever the key: a
//    restart of the main Mac removed threads it had moved to another Mac,
//    their rows there and all. A runner sends it only to a backend of 92
//    or later.
// 93: phone:registerDevice takes platform "webpush" (the Android app's
//    F-Droid build): apnsToken is its UnifiedPush endpoint and the new
//    `webPush` ({ p256dh, auth }) its keys; push.ts posts each notification
//    there itself, encrypted (RFC 8291) and VAPID-signed (webPush.ts). The
//    action phone:webPushKey ({ token }) gives the phone this deployment's
//    VAPID public key to register with. The app registers this way only
//    with a backend of 93 or later.
// 94: virtual runners from the Mac (docs/virtual-runners.md, slice 5): a
//    cloud token is a state machine (valid, dead), boxes:cloudTokens says
//    which; a box whose login has none waits (needsToken) until one is set;
//    boxes:startThread takes cwd and accountId and writes the thread's
//    sidebar row; the exchange gives tokenSetAt; a box says a refused token
//    (boxes:tokenRefused) and fetches the new one (boxes:boxCloudToken);
//    otherRunnersList's box carries service, token and login. A runner
//    offers virtual runners only on a backend of 94 or later.
// 95: sync:addReplyImage takes a live page, mediaType text/html (the
//    livePages experiment, docs/live-pages-design), uploaded as plain bytes;
//    phoneImage carries `mediaType` for a reply's media, so the phones run
//    a page in a sealed view rather than decode it. A runner sends pages
//    only to a backend of 95 or later.
// 96: a threadIndex row (sync:setThreadIndex) takes `request`, Mike's first
//    message to the thread as one line (docs/protocol/threads.md, "What Mike first
//    asked"), for the Mac's Feed of another runner's threads. A runner sends
//    it only to a backend of 96 or later. The Feed was taken out on 23 Nov
//    2026 and runners from then don't send it; the backend still takes it.
// 97: an owned schedule can carry `provider`, with poolId: the kind of
//    login a pool of several kinds starts its threads on, as the Mac's
//    picker had it. A runner sends it only to a backend of 97 or later; an
//    older runner starts the thread on the model's kind.
// 98: a runner's own message row (origin "runner") can carry `wakeReason`,
//    why it sent it in a few words ("Codex answered"), and phone:messages,
//    relay:remoteTail and relay:remoteMessages pass it on, so the phones,
//    the website and another Mac head its quiet note as the Mac does ("Sent
//    by the runner: codex answered"). A runner sends it only to a backend of
//    98 or later.
// 99: thread rows and threadIndex rows can carry `waitState`, what the
//    thread is waiting on, worked out by its runner (docs/protocol/needs-you.md,
//    "Wait state"), so the phone, the website and another Mac draw the same
//    sections as the runner's own Mac. A thread waiting on its own work
//    (onThreads, landing, appRestart) is in view "inbox" though hibernating.
//    A runner sends it only to a backend of 99 or later. An older app ignores
//    it, and leaves out those three, as it skips a hibernating inbox row.
// 100: an owned schedule can carry `starThreads`: each thread it starts
//    begins starred. A runner sends it only to a backend of 100 or later;
//    an older runner starts them unstarred.
// 101: sidebar rows carry poolId and heartbeats carry effective usagePools,
//    read owner-only by relay:remotePools, so Usage follows a remote thread's pool.
// 102: thread and sidebar rows carry optional coordinatorProjectId. Clients
//    show it in Coordinators before Starred; archived still wins.
// 103: thread rows can carry nextPick ("one") and nextSuggested (index into
//    next) for mutually exclusive done-card follow-ups. A runner sends them
//    only to a backend of 103 or later; older apps ignore them.
// 104: an accounts row can carry `resetHint` (why a usage reset is worth
//    using now, how many are left, when the soonest expires) and
//    `usage.resets` with its `readAt`, so other runners merge the newest read
//    of a login's resets and the phone, the website and another Mac draw the
//    hint. relay:queueCommand's `call` takes accounts.useReset, the Mac's Use
//    a reset for a login only that runner has. A runner sends the fields only
//    to a backend of 104 or later.
// 105: relay:queueCommand's `call` takes logins.sealKey and logins.share,
//    the Runners panel's Use this Mac's Claude logins (docs/protocol/settings.md,
//    "This Mac's logins on another runner"): owner key only, and a share
//    carries each login sealed to that runner's key, never in the clear.
// 106: design reviews send the agent's marks and the shots' video/sound to
//    the phone; phone:respondReview takes the phone's own marks.
// 107: mobile model picker parity with the Mac. Heartbeats can carry
//    `defaults` ({ poolId?, accountId?, models?, efforts? }), phone:runners
//    returns `usagePools` and `defaults`, accounts carry `planEnded` and
//    each model's `model` and `description`, threads carry `poolId`,
//    `modelInUse`, `effort` and `effortInUse`, phone:create takes `poolId`
//    and `provider`, and phone:update takes `{ accountId?, poolId?,
//    provider?, model?, effort? }`. A runner sends the new fields only to
//    a backend of 107 or later; older phones ignore them.
// 108: a runner request's claim requires a completed requests.confirmStart
//    command from the runner that still held its approval card.
// 109: the owner runner can publish, look up and remove hosted HTML artifacts.
// 110: hosted HTML artifacts use file storage up to 10 MiB, allow inline
//    scripts in an opaque offline sandbox, and support private/public visibility.
// 111: optional per-pool backup choices on shared members and usage pools.
// 112: an `update` command from the main Mac can also change a thread's
//    `effort` (a known effort level, or null for the model's own level),
//    and `sync:finishCommand` keeps the command's `result` for effort-only
//    updates too. The Mac's runner sends `effort` on remote `threads.update`
//    only from 112; an older backend refuses it.
// 113: an approval card on a thread's row can carry `reason`, what made it
//    ask (Auto's safety check, a rule, a hook), which the phones, the website
//    and another Mac's relay show under its title. A runner sends it only to
//    a backend of 113 or later; an older phone ignores it.
// 114: videos from the phone (docs/protocol/threads.md, "Videos from the
//    phone"). phone:send and phone:create take optional `videos`
//    ({ chunks: Id<'_storage'>[], name? }[]), each chunk uploaded through
//    phone:imageUploadUrl and /phone/upload (1 chunk for compressed clips up
//    to 10 MB, up to 12 chunks for larger ones). phone:waiting adds optional
//    `videos` when non-zero. Older phones never send `videos`; a newer phone
//    offers videos only from 114.
// 115: owned schedules may treat their selected model as a preference and
//    fall back to another login in the same pool.
// 116: synced starred models across Mac and phones (`starredModels` table,
//    phone:starredModels, phone:setStarredModels, sync:starredModels,
//    sync:setStarredModels). Queries return null when unset (so a client with
//    local stars can seed once with onlyIfUnset) and `{ models, rev }` once set.
// 117: shared memory accepts `vault/...` paths for the unified git-backed
//    Memory Vault (memoryVault experiment). Older backends reject them, so
//    runners upload `vault/...` paths only from 117.
// 118: synced cross-device user preferences (`userPrefs` table,
//    phone:userPrefs, phone:setUserPrefs, sync:userPrefs, sync:setUserPrefs)
//    carrying `recentSlash`, `lastPicker`, `accent` and `dictationWords` with
//    per-field monotonic `revs` and per-field `onlyIfUnset` seeding.
// 119: boxes:deleteThread (owner only) deletes an archived virtual runner's
//    thread, its save, any kept box, its rows and its runner immediately
//    rather than waiting out deleteAfterDays twice over. A runner calls it
//    only on a backend of 119 or later.
// 120: schedule execution inputs are compared transactionally; remote run
//    requests carry their caller ceiling and require an authority-aware claim.
// 121: hosted HTML artifacts can declare isolated server-side tables stored in
//    the `artifactData` Convex component, served through `/a/<slug>/data` with
//    per-table access rules and slug-scoped owner capability tokens.
// 122: project tasks and open questions (`projectTasks` table, sync:projectTasks,
//    sync:putProjectTasks; docs/protocol/projects.md, "Tasks"). A runner keeps
//    them in its own tasks.json before 122.
// 123: a hosted page's rows read in pages (`cursor`), and its owner's table
//    list carries each table's row count, for the app's Data view.
// 124: phone:projectTasks and phone:setTaskState, a project's tasks for the
//    iPhone's project sheet and the website (tick off or open again).
// 125: sync:artifactDataWatch, which a runner follows while a page's Data view
//    is open, so new rows show up without a Refresh.
// 126: phone:createTask adds a task or question to a project from the website
//    or the phone.
// 127: sync:saveSchedule takes `mustExist` (updates refuse to resurrect a
//    deleted schedule) and preserves run state unless timing changed;
//    sync:scheduleRan takes `expectAt` so a paused one-off still records
//    `finishedAt`; moves:move looks up an unlisted move by id (and owner).
// 128: sync:threadsOf, messageHeads, sharedThreads and prune take an optional
//    `cursor` and go a page at a time (`{ page, cursor, done }`; prune
//    `{ removed, cursor, done }`), as a runner key's whole lists can be more
//    than one call may read (Daybreak 230); without it, the old answers,
//    bounded for a runner key. A runner key's project tasks are capped in rows
//    and bytes, a task past them answered `full` by putProjectTasks (231).
// 129: visitor access requests on private hosted HTML pages
//    (`artifactAccessRequests` table, `/a/<slug>/access-request`,
//    `/a/<slug>/access-status`, sync:artifactAccessRequests,
//    sync:resolveArtifactAccessRequest, phone:artifactAccessRequests,
//    phone:resolveArtifactAccessRequest).
// 130: usagePools entries carry optional `folderKept: true` when a pool is
//    tied to specific folders, so phones skip them as defaults and don't
//    remember them in synced `lastPicker.poolId`.
// 131: design reviews on another runner from the desktop app: relay:queueCommand
//    accepts `designReviews` and `respondReview`, and relay:reviewImages reads
//    the stills, clips, sounds and HTML files that runner uploaded for a review.
// Note: Pocket and Quick Ask were removed without bumping API_VERSION;
// `phone:pocket`, `phone:removePocketCard`, and `phone:quickAsk` remain as
// legacy stubs for older mobile clients.
// Note: since 7 Dec 2026 (Daybreak 240, 241), with no bump as no client asks
// for anything new: phone:cancel refuses another token's send, and
// phone:registerDevice, setNotifications and setViewing another token's phone
// (registerDevice moves one with its pushKey).
// 131: optional Linear-style task metadata on projectTasks (`list`, `priority`,
//    `kind`, `links`). Runners strip these fields when writing to backends
//    before 131 and preserve them locally across snapshots.
// 132: runner screens (experiment runnerScreens, runner/src/screen.ts):
//    sync:heartbeat takes an optional `screen` ({ state, needs?, message?,
//    host? }, checked and cut to fit, never refused), kept on the runners row
//    and returned by sync:runnersList and sync:otherRunnersList;
//    relay:queueCommand's `call` takes `screen.set` ({ on }) and
//    `screen.token` ({ key }, a raw X25519 public key in base64).
// 133: the heartbeat's `screen` takes `port` (1 to 65535, else left out),
//    the port the screen is served on, so the main Mac opens it only there.
// 134: relay:queueCommand's `send` takes `by: "agent"` (an agent on the main
//    Mac sent it, not Mike), with its `ceiling` (a permission mode) and
//    `outside` (the source its sender is held back by, 40 characters), and
//    then keeps no `answers`. A backend before it dropped all three and that
//    runner took the words as Mike's, so a runner refuses to send an agent's
//    message through one.
// 135: relay:queueCommand's `create` keeps `outside`, and relay:fileRequest's
//    request takes it (runnerRequests.outside, read back by
//    relay:runnerRequest): the source the asking thread is held back by, 40
//    characters. A thread a held-back one starts on another runner starts
//    held back too. A backend before it dropped the one and refused the
//    other, so a runner refuses to start one through it.
// 136: relay:queueCommand's `create` takes `by: "agent"` with `starter` (the
//    main Mac's thread that asked for it), so that runner records the new
//    thread as started by a thread, not Mike. A backend before it dropped
//    them and that runner took the thread as Mike's own, so a runner
//    refuses an agent's create through one. `by: "agent"` with no `starter`
//    is refused.
// 137: sync:artifactsList (owner key only): every hosted HTML page's link,
//    title, visibility, whether it has tables, size, when it last changed
//    and the hash of its file's path, for the runner's Live pages list
//    (artifacts.list). A backend before it has no such function, so a
//    runner lists only the pages it has seen opened itself.
// 138: relay `create` from the main Mac may say `passedBack: true` with an
//    agent's starter (its replies go back to that thread, so the runner puts
//    it away once it's finished), and a `send` may be `by: "runner"` with
//    `wakeReason`, `ceiling` and `outside`: a note from the main Mac's own
//    tools, which the runner takes as its own note, not Mike's words. A
//    backend before it drops both.
// 139: accounts and usageReadings take usage.spendLimitUntil, the time
//    Claude can be tried again after an individual spend limit.
// 140: sync:artifactPreview gives the owner's runner a single hosted page
//    for the desktop viewer. Earlier backends still offer Open on web.
// 141: Tasks workspace. A heartbeat opts in to capture from the phone and
// browser. Tasks can have several projects, tags and an activity history.
// API 142: phone:create accepts a retry key for queued text threads.
// API 143: the other-runner lists can say when a personal cloud runner can be woken.
// 144: which runners get the main Mac's memory is the owner's word, one
//    runner at a time (runners.memoryAccess; sync:setRunnerMemoryAccess and
//    sync:listRunnerMemoryAccess, owner only). sync:memorySince answers a
//    runner key not switched on with no rows, `seq` 0 and `access` ("off" or
//    "unset"; "on" with its rows otherwise), and sync:offerMemory refuses it.
//    Never chosen counts as not on, so every runner with a key of its own
//    stops getting memory until the main Mac switches it on. A runner from
//    before reads the answer as nothing new and keeps what it has; a backend
//    from before gives no `access`, which a runner takes as on.
// 145: thread rows carry `doneTasks` ({ closes: [{ taskId, number, title,
//    on }], offers: [{ text, number? }] }), the done card's Tasks strip with
//    the Tasks experiment on, and phone:update takes `{ trackOffer: text }`
//    and `{ taskClosing: { taskId, on } }` for its ticks
//    (docs/protocol/task-workspace.md, "On the phone and the website"). An
//    older runner sends no strip, so no app offers the ticks to it. Offers
//    were retired on 18 Dec 2026: the strip carries closes only and a
//    runner refuses trackOffer; the field and the change stay for old apps.
// 146: sync:deleteProjectTasks removes tasks the user deleted for good, with
//    their activity, and keeps the runner's task counts right. A runner from
//    before never calls it; one from after won't call it on an older backend.
// 147: phone:createTask takes `details` and `threadId` (the thread a Done
//    card follow-up was saved from, which must be on that runner; it marks
//    the created activity, not threadIds). The iPhone and the website offer
//    Save as task on follow-up rows only from 147, so they never send the
//    new args to a backend that would refuse them.
// 148: the runner's heartbeat carries `taskBadge` ({ count, tone }), kept on
//    its runners row: open tasks overdue, due today or urgent, for the Tasks
//    button on the iPhone and the website. An older backend refuses the
//    field, so the runner sends it only from 148.
// 149: a note row (role "note") can carry `noteCard` ({ kind, warning?,
//    headline, detail?, facts? }), what its pill shows on the phones and
//    the website, worked out by the runner from the sentence as the Mac
//    does (runner/src/note-card.ts). phone:messages and the relay's pages
//    return it. A kind the backend doesn't know is kept as "other", and the
//    card only on a note. A runner sends it only to a backend of 149 or
//    later; an app given a note without one draws a plain pill.
// 150: an open card's asks can carry `rule` ({ title, remove?, add? }), a
//    rule card's change in parts (a rule added, or one line of the rules
//    replaced or taken out), so a Mac reading another runner's thread draws
//    it in a block as it does for its own runner's. The ask's `action` still
//    says all of it, for an app that draws the words alone. An older runner
//    sends none, and an older backend gets the asks without.
// 151: the archive's text files (archive.ts; docs/protocol/keys.md, "Archive text"):
//    archive:textUploadUrl, the /archive/upload route, archive:addText,
//    dropText, textMarks, textThread, discardText and the owner's
//    allowTextUploads, with tables of
//    their own (archiveUploads, archiveText, archiveMarks, archiveUsage).
//    Only a runner with the archiveSearch experiment on calls them (runner
//    ARCHIVE_TEXT_API_VERSION); an older runner, phone or website sees no
//    change, and a thread cleared or moved reads the empty tables once.
// 152: the archive's limits and re-sends (archive.ts; docs/protocol/keys.md,
//    "Archive text"): the owner sets the text limit (archive:setLimits,
//    textLimits; table archiveSettings, by default 450 MiB, the old 700 MiB
//    cap's place: a deployment holding more stops taking new text until
//    the owner raises it). A mark keeps `high`, how far its stored text
//    reached, and a drop with `keep` leaves the mark at -1 rather than
//    deleting it (a thread made private, or an older runner, drops
//    without); a stretch past throughSeq and up to `high` is a re-send,
//    which may go 64 MiB past the limit (textUploadUrl `resend`, decided by
//    the mark; its unnamed file goes in an hour, expireResend), and a
//    ticket may say its file's size (`bytes`). archive:textUsage reads the
//    usage alone. usage gains textTotal and limit, and `cap` is the
//    default to a runner not allowed to upload; marks, textThread, addText
//    and dropText answers gain `high`. An older runner sends none of the new
//    arguments and reads `cap` as before; a runner against a 151 backend
//    sends none of them either (sync.ts ARCHIVE_LIMITS_API_VERSION).
// Note: since 19 Dec 2026 (stage 3, piece A2), with no bump as no client
// calls or reads anything new yet: archive:nums, the rev and num counters,
// `rev`, `num` and `holes` in the archive's answers (only for the caller's
// own mark, as `high` now is), and uploads and usage of kind `index`.
// Runners of 152 ignore the new answer fields; the runner that first calls
// nums or reads rev bumps this (154, below) and copes with a backend
// without them.
// 153: the phone's New task box. phone:createTask takes `autoFields` (any of
//    title, list, priority, projects, tags, due, kind; anything else is
//    badArgs) and the fields picked by hand, `list`, `priority`, `due`
//    (YYYY-MM-DD) and `kind`, all only on a capture (projectIds or tags
//    given, or unfiled). The row keeps autoFields as `autoFill`, which
//    sync:projectTasks gives the runner: one that knows it fills those fields
//    in with its model once, as tasks.create does, and its next write drops
//    it. sync:putProjectTasks takes `autoFill` too, so an older runner that
//    sends the row back as it heard it isn't refused. A phone sends the new
//    arguments only to a backend of 153 or later.
// Note: since 19 Dec 2026, with no bump as nothing new is asked for: the
// runner screens experiment (132, 133) is taken out. sync:heartbeat still
// takes `screen` but drops it (a row's old one goes with its next
// heartbeat); sync:runnersList and sync:otherRunnersList no longer return
// it; relay:queueCommand refuses `screen.set` and `screen.token` calls.
// 154: the archive's stage 3 groundwork, numbered now that a runner relies
//    on it (docs/archive-search-plan.md; in since piece A2, the note above).
//    A runner calls archive:nums (its index segments' thread numbers) only
//    from 154 (sync.ts ARCHIVE_NUMS_API_VERSION): against 153 or older it
//    builds no segment and tb status says why; the answers' new fields it
//    reads where they are and does without where they aren't. Older runners
//    ignore them.
// 155: phone:updateTask, the phone's Tasks screen changing a task: any of
//    its state, list, priority, due date (YYYY-MM-DD), projects, tags, title
//    and details from the rev it showed, written as the runner's
//    tasks.update writes them (null clears; dropping drops the open tasks
//    under it), each a history entry in the runner's words
//    (runner/src/task-changes.ts). A field set there leaves the row's
//    `autoFill`. Answers { rev }, the same rev for no change, or null when
//    stale; counts against setTaskState's allowance. A runner that knows it
//    stops showing a field changed elsewhere as automatic and lets a new
//    state settle a closing note; an older one takes the row as it takes
//    setTaskState's. A phone calls it only on a backend of 155 or later and
//    keeps setTaskState for older ones.
// 156: phone:update's unarchive takes `verdict: "shouldHaveShown"`, Quiet
//    inbox's "Should've shown me" (the button on an archive note's box on
//    the website and the phones): the runner brings the thread back and
//    writes the wrong hide down, as the Mac's does. relay:queueCommand
//    passes it on an unarchive too. An app sends it only to a backend of
//    156 or later; a runner from before brings the thread back without it.
// 157: thread rows can carry `council` ({ stage, startedAt, round?,
//    finishing?, canFinish?, models: [{ name, status, active? }] }): a
//    council under way in the thread, for the stage bar the phone and the
//    website draw, with Finish now and Stop on it (they send `/council
//    finish` and `/council stop` as a typed message). Absent once it ends.
//    A runner sends it only to a backend of 157 or later; an older app
//    ignores it.
// 158: userPrefs carries `taskViews`, the Mac's saved task views as one
//    whole list (docs/protocol/task-workspace.md, "Saved views (desktop)"):
//    at most 50 objects, each with an `id` ("v_" and 6 to 20 of a-z0-9) and
//    a `name` (1 to 40 characters), at most 16 KB each and 256 KB in all,
//    everything else in a view kept as it came. An older backend's validator
//    refuses the field, so a runner sends it only to 158 or later.
// 159: phone:parseView({ token, runnerId, text, current? }), the website's
//    saved view in words: a `parseView` command for no thread, answered
//    with the runner's tasks.parseView reply as phone:command's `result`
//    ({ view?, unused, reason?, changed? }). text 1 to 500 characters,
//    current an object of at most 16 KB as JSON. A heartbeat's
//    `parseView: true` (with taskWorkspace only) says the runner answers
//    it, and phone:runners passes it on; phone:parseView refuses a runner
//    without it (badArgs), so nothing waits on a runner from before. A
//    runner sends the flag only to 159 or later, whose validator takes it.
// 160: sync:projectTasksSince { key, runnerId, since? } answers { tasks,
//    newest?, more? }: without `since` every task, as sync:projectTasks;
//    with it only those written at or after `since`, oldest first. Each
//    projectTasks row keeps Convex's time of its last write (`changedMs`,
//    never sent out). A runner follows it from 60 s before `newest`,
//    so a change re-reads only what changed rather than the whole list
//    (docs/protocol/projects.md, "Tasks"). A runner asks only a backend of
//    160 or later and keeps sync:projectTasks for older ones.
// 161: the runner's heartbeat can carry `agentFinished` ([{ taskId,
//    threadId }], at most 100): the open tasks of the user's an agent says it
//    finished, waiting on a tick on that thread's Done card or shelved after
//    an archive (docs/protocol/task-workspace.md, "Closing on the done
//    card"). Convex keeps it on the runners row only with Tasks on and
//    phone:runners returns it, so the phone's and website's Tasks say "Agent
//    finished" on those rows. phone:update's taskClosing takes `settle: true`
//    (with on false): the user says it isn't finished, and the runner drops
//    the note. A runner sends the field, and an app sends settle, only to a
//    backend of 161 or later; an older runner sends neither and an older app
//    ignores the field.
// 162: sync:appendBodies takes `unknownJob` on a withheld body: a read of a
//    background job whose start its runner never saw (a restart reads again
//    only from its head). A full body with its answer at that seq stays over
//    it; the mark isn't stored. A runner sends it only to 162 or later.
// 163: thread rows can carry `nextNotes`, parallel to `next`: why the agent
//    suggests each follow-up, drawn as a muted line under its row ("" for a
//    row with none). A runner sends it only to a backend of 163 or later; an
//    older app ignores it and ticking a row still sends only its text.
//    Retired 23 Dec 2026: Mike had the line taken out, so no runner sends it
//    now and no app draws it; an older runner's is still taken.
// 164: the runner's heartbeat can carry `taskBadges` ([{ color: "red" |
//    "amber" | "blue", count, view }]): a pill for each saved view holding a
//    badge colour, the open tasks it matches, and the view's name
//    (docs/protocol/task-workspace.md, "The Tasks badge"). Kept on the
//    runners row only with Tasks on, at most one per colour, whole counts
//    of 1 to 1,000,000, names cut to 40 characters, and returned by
//    phone:runners beside `taskBadge`, which runners still send for older
//    apps. [] is kept: the views hold no badge that counts anything, so the
//    apps show no pill rather than taskBadge. A runner sends it only to a
//    backend of 164 or later; an app without it shows taskBadge.
// 165: a note row's `noteCard` can carry `full`, what its box says when it
//    isn't the note's whole text (the "Out of Claude" note a usage limit's
//    switch leaves: its sentence alone, its other lines being the pill and
//    the facts), and the kind `model`, drawn with a cpu, which a backend
//    from before keeps as "other". A runner sends `full` only to 165 or
//    later; an app given a card without it shows the whole note.
// 166: phone:carryOn({ token, threadId, index, text }), the done card's
//    "Start it in a new thread" on one follow-up row: a `create` command on
//    the thread's own runner, naming the thread, with `text: ""` and
//    `carryOn: { threadId, index, text }`; relay:queueCommand's `create`
//    takes the same from the main Mac. That runner starts it through its
//    threads.carryOn, which checks the row and picks the folder, login and
//    the rest from the source thread. The command's resultThreadId is the
//    new thread. A runner from before 166 refuses it ("nothing to send")
//    rather than starting a plain thread, as the row's text is only in
//    `carryOn`. The apps show the menu item only from 166
//    (CARRY_ON_API_VERSION in each app; runner/src/protocol.ts).
// 167: a note row (role "note") can carry `startedThreadId`, the thread a done
//    card's follow-up was started in (166), and phone:messages and the relay's
//    pages return it: the note's pill opens that thread on the phones, the
//    website and another Mac. A runner sends it only to 167 or later; a note
//    without it is only words. The shared page has no notes.
// 168: an owned schedule can carry `waitingFor`, the work its thread started
//    and is waiting on ("the YouTube upload"), which puts the thread under
//    Running (docs/protocol/needs-you.md, "Wait state"). A runner sends it
//    only to 168 or later; without it the thread hibernates as before.
// 169: the archive's index segments go up (stage 3, piece B):
//    archive:liveSegments, archive:indexUploadUrl and the archive:putSegment
//    action (docs/protocol/keys.md), which a runner calls only from 169 and
//    then only from `tb archive build --upload`. Against an older backend a
//    runner builds no segment for Convex and says the backend is too old.
// 170: thread rows and threadIndex rows can carry `turnStartedAt`, when the
//    turn under way started: what a working row's timer counts from.
//    lastActivityAt moves with every message sent into the turn, so a row
//    said 39m of a turn 1h 35m old. A runner sends it only to 170 or later;
//    an app given a row without it counts from lastActivityAt as before.
// 171: a shared pool can carry `keepThreads`: its folders' threads run on its
//    logins only (docs/protocol/settings.md, "Kept folders"). sync:savePools
//    keeps it as it was when a runner from before leaves it out, and a runner
//    sends it, true or false, only to 171 or later.
// 172: the owner's cloud runner on Fly is made, woken and deleted from here
//    (cloudHost.ts: setUpCloud, cloud, removeCloud, exchange), and the
//    CLOUD_RUNNER_FLY setting is gone (a trial machine it woke isn't woken
//    any more: delete it on fly.io). A Mac's runner asks for one only of
//    172 or later (CLOUD_HOST_API_VERSION).
// 173: the reply that woke a thread, for another Mac (docs/protocol/
//    hibernation.md, "The reply that woke it"). A message row from the runner
//    itself, or a note row, can carry `reply` ({ id, from, app?, subject?,
//    text?, at?, url? }), which the relay's pages return; the phones' and the
//    shared page's don't. A thread row can carry `keepWaiting` ({ id, from,
//    app? }) while its wait can still be put back, and relay:queueCommand's
//    `update` takes `keepWaiting: <that id>` for that. One asleep until a
//    person does something carries `wakeWhen` ({ said, topic?, person, agent?,
//    watched? }), for the waiting card on another Mac. A runner sends the
//    fields only to 173 or later, and only a row with `keepWaiting` is
//    offered the command.
// 174: phone:messages returns `reply` (173) too, so the phones and the
//    website draw the message that woke a thread as its sender's, as the
//    Mac does. The shared page still doesn't have it.
// 175: phone:prStates({ token, threadId, urls }), the title and state of the
//    pull requests a thread links to, for their pills on the phones and the
//    website: a `prStates` command for no thread, answered with
//    [{ url, state, title? }] as phone:command's `result`. It returns null,
//    queueing nothing, unless the thread's runner is online and its heartbeat
//    says `prStates: true`, which a runner sends only to 175 or later.
// 176: a thread started on the owner's cloud runner from the Mac's Runs on
//    (docs/protocol/cloud-start.md): the `call`s cloud.prepare,
//    cloud.thread and github.signIn, which wake it as logins.share now does
//    too, and `cloud` on a relay:queueCommand `create`. A runner offers Cloud only to
//    176 or later (CLOUD_HOST_API_VERSION).
// 177: a task's Ask librarian box on the phones and the website
//    (docs/protocol/task-workspace.md, "Asking from the phone and the
//    website"): phone:askTask({ token, runnerId, taskId, text, turns? }) and
//    phone:applyTaskChanges({ token, runnerId, changes, undo? }), both an
//    `askTask` command for no thread, answered as phone:command's `result`
//    with tasks.ask's reply, or { undo }. phone:cancel takes one back while
//    its runner hasn't started it. Only for a runner whose heartbeat says
//    `askTask: true`, which it sends only to 177 or later.
// 178 (this fork): private snapshots explicitly shared from desktop file previews.
export const API_VERSION = 178;
