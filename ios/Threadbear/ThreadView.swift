import SwiftUI
import ThreadbearKit

struct ThreadView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    let threadId: String
    @State private var detail: ThreadDetail?
    @State private var loaded = false
    @State private var draft = ""
    /// The last command sent from here, until the runner has taken it.
    @State private var sent: (id: String, status: CommandStatus?)?
    /// From API 57: every message from the phone the runner hasn't applied
    /// yet, from here or another phone, each shown dimmed with a Cancel.
    @State private var waiting: [WaitingSend] = []
    /// Cancels on their way, so the button can't be tapped twice.
    @State private var cancelling: Set<String> = []
    /// Ones that have left the waiting list, kept faded as "Sending…" until
    /// their message is in the transcript (30 s at most), as the transcript
    /// can come a moment later, or until settle() finds they failed.
    @State private var gone: [WaitingSend] = []
    @State private var hibernateTarget: PhoneThread?
    @State private var renameTarget: PhoneThread?
    /// The share sheet (sharing by link) is open.
    @State private var shareShown = false
    /// The model picker sheet (pool, provider, model, effort, login) is open.
    @State private var modelPickerShown = false
    @State private var markSeenGate = MarkSeenGate()
    /// The oldest seq when "Load earlier" was tapped, until older messages
    /// arrive (the oldest seq changes) or the runner says it couldn't.
    /// (A backend before API 2.)
    @State private var loadingBefore: Int?
    /// From API 2: the newest `firstPage` messages and tool lines live from
    /// Convex, and older chunks read once as you scroll back (MessageHistory).
    @State private var history = MessageHistory()
    /// A chunk of older rows has been asked for and hasn't come yet.
    @State private var loadingChunk = false
    /// A finger's on the list, or it's still gliding from a flick.
    @State private var scrolling = false
    /// Older rows that came while `scrolling`, put in once it stops: a live
    /// page reaching further back than the rows shown, or a chunk (with the
    /// seq it comes before).
    @State private var heldPage: MessagePage?
    @State private var heldChunk: (page: MessagePage, before: Int)?
    /// Older rows have just gone in above: until then, the list's next growth
    /// is theirs, and the view moves down by it to stay on the same rows.
    /// Older rows that fold into what's there (more of a cut-off turn's work)
    /// may not change the height, so it doesn't wait forever. Not half a
    /// second either: a chunk of long replies took longer than that to lay
    /// out on 8 Nov and left the view at the top. A new message arriving in
    /// the meantime scrolls to the bottom anyway.
    @State private var prependedUntil: Date?
    @State private var scrollPosition = ScrollPosition()
    /// Answers picked on the open card of asks (ask index to choice), until
    /// they're sent; the composer sends them along with what's typed.
    @State private var picks: [Int: Int] = [:]
    @State private var pickedFor: Double?
    /// The card of asks' Add details box: sent after the picks, before
    /// anything typed in the composer, and kept if the send's refused.
    @State private var askNote = ""
    /// Follow-ups ticked on the done card, and the reply it's under.
    @State private var nextPicks: Set<Int> = []
    /// Done card rows with Ask what this means on, for the card ticked on (nextPickedFor).
    @State private var nextExplains: Set<Int> = []
    @State private var nextPickedFor: Int?
    /// Save as task: the follow-up whose sheet is open, what each row of the
    /// card saved as (for the card's life, under the reply at `seq`), and a
    /// short "Saved #N to Backlog" after a save.
    @State private var followUpToSave: FollowUpToSave?
    @State private var savedFollowUps: (seq: Int?, rows: [Int: String]) = (nil, [:])
    @State private var savedToast: String?
    /// A card's answer is on its way to the backend: it spins and can't be
    /// pressed again. Uploading first can take a while.
    @State private var sendingCard = false
    /// That answer's command, watched to its end, as an older backend's
    /// refusal comes after `taken`, when `sent` has already gone.
    @State private var answeredCommand: String?
    /// The card of asks, and the reply under a done card, that's been answered
    /// from here. `sent` goes when the runner takes the message, which is before
    /// the thread's row says so, and the card coming back live for that moment
    /// could be pressed twice.
    @State private var answeredAsks: Double?
    @State private var answeredDone: Int?
    /// The working a work: link opened.
    @State private var workLink: ThreadLinks.Hit?
    /// The plan open in its sheet, from its card or the card it waits on.
    @State private var planShown: PhoneMessage?
    @State private var designReviewShown: DesignReviewTarget?
    @State private var designReviewDrafts: [String: DesignReviewDraft] = [:]
    @Environment(\.pushThread) private var pushThread
    @State private var projectShown: ProjectTarget?
    static let firstPage = 80
    static let morePerPage = 200

    var body: some View {
        Group {
            if let detail {
                content(detail)
            } else if loaded {
                ContentUnavailableView("This thread's gone", systemImage: "questionmark.folder",
                                       description: Text("It may have been deleted on the Mac."))
            } else {
                ProgressView()
            }
        }
        .navigationTitle(detail.map { model.title(of: $0.thread) } ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let thread = detail?.thread {
                // The Mac's header: the project's icon (or a folder) before the title.
                ToolbarItem(placement: .principal) {
                    let header = HStack(spacing: 6) {
                        ProjectIconView(project: thread.projects?.first.flatMap { model.project($0.id, runnerId: thread.runnerId) }, title: thread.projects?.first?.title, size: 20)
                        Text(model.title(of: thread))
                            .font(.headline)
                            .lineLimit(1)
                    }
                    // Its project's State and tasks (ProjectSheet.swift).
                    if model.hasProjectTasks, let p = thread.projects?.first {
                        Button { projectShown = ProjectTarget(runnerId: thread.runnerId, projectId: p.id) } label: {
                            HStack(spacing: 3) {
                                header
                                Image(systemName: "chevron.down").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityElement(children: .combine)
                        .accessibilityHint("Shows \(p.title)'s State and tasks")
                    } else {
                        header.accessibilityElement(children: .combine)
                    }
                }
                if model.hasDesignReviews && (thread.pendingReviews ?? 0) > 0 {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { designReviewShown = DesignReviewTarget(id: "") } label: {
                            Label("Reviews", systemImage: "rectangle.on.rectangle")
                        }.accessibilityHint("Read the pending design reviews and answer")
                    }
                }
                menu(model.shown(thread))
            }
        }
        .fullScreenCover(item: $designReviewShown) { target in
            DesignReviewsView(threadId: threadId, reviewId: target.id, drafts: $designReviewDrafts)
        }
        .hibernateDialog(for: $hibernateTarget, leaving: { dismiss() })
        .renameDialog(for: $renameTarget)
        .sheet(item: $followUpToSave) { followUp in
            if let thread = detail?.thread {
                SaveTaskSheet(thread: thread, followUp: followUp, projects: model.projectList.filter { $0.runnerId == thread.runnerId || $0.runnerId == nil }) { number, project in
                    markSaved(followUp, number: number, project: project)
                }
            }
        }
        .overlay(alignment: .top) {
            if let savedToast {
                Text(savedToast)
                    .font(.subheadline)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(.regularMaterial, in: Capsule())
                    // At the top, clear of the card it's about and the composer.
                    .padding(.top, 8)
                    .transition(.opacity.combined(with: .move(edge: .top)))
                    .accessibilityAddTraits(.isStaticText)
            }
        }
        .animation(.easeOut(duration: 0.2), value: savedToast)
        .sheet(item: $projectShown) { target in
            ProjectSheet(target: target) { pushThread($0) }
        }
        .sheet(isPresented: $shareShown) {
            // The live row, so the sheet follows the runner's answer.
            if let thread = detail?.thread { ShareThreadSheet(thread: model.shown(thread)) }
        }
        .sheet(isPresented: $modelPickerShown) {
            if let thread = detail?.thread {
                let shownThread = model.shown(thread)
                let ctx = model.modelPickerContext(for: shownThread)
                ModelPickerSheet(
                    context: ctx,
                    now: model.now,
                    initiallyExpandedLogin: model.expandsLoginAtLaunch,
                    starredModels: model.starredModels,
                    onToggleStar: { provider, id in
                        model.toggleStarredModel(provider: provider, id: id)
                    },
                    onPickModel: { row, column, provider in
                        if let change = ctx.changeForPickingModel(row: row, column: column, provider: provider) {
                            model.updateSettings(threadId: thread.threadId, change: change)
                        }
                    },
                    onPickEffort: { level in
                        if ctx.effectiveEffort != level || ctx.effort != level {
                            model.updateSettings(threadId: thread.threadId, change: ctx.changeForEffort(level))
                        }
                    },
                    onPickLogin: { accountId, column in
                        if let change = ctx.changeForLogin(accountId: accountId, column: column) {
                            model.updateSettings(threadId: thread.threadId, change: change)
                        }
                    }
                )
            }
        }
        // model.connection in each id: a fresh Convex client after the app
        // comes back from the background, so these follow it, not the old one.
        .task(id: "\(threadId):\(model.connection)") { await follow() }
        // Opening a thread takes its notification down, as on Android.
        .task(id: threadId) { if !model.isFake { await DeliveredNotifications.clear(threadId: threadId) } }
        // While it's on screen with the app in front, its pushes skip this
        // phone: said every 30 s, and cleared on leaving it, going to the
        // background or locking (phone:setViewing). A killed app stops
        // counting after 90 s by itself.
        .task(id: "\(threadId):\(scenePhase == .active)") {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                model.viewing(threadId, open: true)
                try? await Task.sleep(for: .seconds(30))
            }
            model.viewing(threadId, open: false)
        }
        .task {
            if model.isFake, ProcessInfo.processInfo.arguments.contains("-ThreadbearReview") {
                designReviewShown = DesignReviewTarget(id: "sample-review")
            }
            // For sim-shots.sh: the share sheet open, the thread shared.
            if model.isFake, ProcessInfo.processInfo.arguments.contains("-ThreadbearShare") {
                for _ in 0..<50 where detail == nil { try? await Task.sleep(for: .milliseconds(100)) }
                if let thread = detail?.thread, thread.share?.isOn != true { model.share(thread, .on) }
                shareShown = true
            }
            if model.isFake, model.opensModelPickerAtLaunch {
                for _ in 0..<50 where detail == nil { try? await Task.sleep(for: .milliseconds(100)) }
                model.opensModelPickerAtLaunch = false
                modelPickerShown = true
            }
            // For sim-shots.sh: Save as task on the card's first follow-up,
            // its sheet open ("savetask"), or saved already ("savedtask").
            let args = ProcessInfo.processInfo.arguments
            if model.isFake, args.contains("-ThreadbearSaveTask") || args.contains("-ThreadbearSavedTask") {
                for _ in 0..<50 where detail == nil { try? await Task.sleep(for: .milliseconds(100)) }
                // And its messages, which key the card.
                try? await Task.sleep(for: .seconds(1))
                if let thread = detail?.thread, let text = thread.next?.first {
                    let seq = Turns.doneCardSeq(history.live != nil ? history.messages : detail?.messages ?? [])
                    let followUp = FollowUpToSave(index: 0, seq: seq, text: text)
                    if args.contains("-ThreadbearSavedTask"), let backend = model.backend,
                       let made = try? await backend.createTask(runnerId: thread.runnerId, title: FollowUpTask.title(text), projectIds: [],
                                                                details: FollowUpTask.details(text), threadId: thread.threadId) {
                        markSaved(followUp, number: made.number, project: nil)
                    } else {
                        followUpToSave = followUp
                    }
                }
            }
            // For sim-shots.sh: the done card's first ⋯ menu open
            // ("done-menu"), or its rows ticked, asked about and started in
            // a new thread ("done-states").
            if model.isFake, args.contains("-ThreadbearDoneMenu") || args.contains("-ThreadbearDoneStates") {
                for _ in 0..<50 where detail == nil { try? await Task.sleep(for: .milliseconds(100)) }
                try? await Task.sleep(for: .seconds(1.5))
                if args.contains("-ThreadbearDoneStates"), let thread = detail?.thread, let next = thread.next, next.count > 2 {
                    nextPickedFor = Turns.doneCardSeq(history.live != nil ? history.messages : detail?.messages ?? [])
                    nextPicks = [0, 2]
                    nextExplains = [1]
                    carryOn(thread, card: nextPickedFor, index: 2)
                }
                #if DEBUG
                if args.contains("-ThreadbearDoneMenu") {
                    // With the states, the started row's: once it's made.
                    let states = args.contains("-ThreadbearDoneStates")
                    if states { try? await Task.sleep(for: .seconds(3)) }
                    MenuOpener.open(row: states ? 2 : 0)
                }
                #endif
            }
            // For sim-shots.sh: a reply box with something typed in.
            if let text = model.draftText {
                draft = text
                model.draftText = nil
            }
        }
        // hasLoginNotes too: the page is asked for with or without the notes,
        // and a watch begun on the backend version kept from last time stays
        // as it was asked when the real one arrives (Codex's review, 13 Nov).
        .task(id: "\(threadId):\(model.hasMessagePages):\(model.hasLoginNotes):\(model.connection)") { await followMessages() }
        .task(id: "\(threadId):\(history.lateImagesFrom ?? -1):\(model.connection):\(model.apiVersion ?? 0)") { await followLateImages() }
        .task(id: "\(sent?.id ?? ""):\(model.connection)") { await followCommand() }
        .task(id: answeredCommand) {
            guard let id = answeredCommand, await model.commands.outcome(.answer(threadId), commandId: id, throughTimeOuts: true).isFailed,
                  answeredCommand == id else { return }
            // Refused, even after the runner took it: its card comes back.
            answeredAsks = nil
            answeredDone = nil
        }
        .task(id: "\(threadId):\(model.canSeeWaiting):\(model.connection)") { await followWaiting() }
    }

    private func content(_ detail: ThreadDetail) -> some View {
        let thread = detail.thread
        // From API 2 the page from phone:messages (tool lines included);
        // until it arrives, and on an older backend, phone:thread's messages.
        let messages = history.live != nil ? history.messages : detail.messages
        let keepTurn: String? = switch thread.status {
        case .error, .stopped, .waiting:
            messages.last { $0.role != .note }?.turn
        default:
            (thread.needs == "you" || (thread.review?.findings.contains { $0.outcome == "left" } ?? false))
                ? (thread.cardTurn ?? messages.last { $0.role != .note }?.turn)
                : nil
        }
        let items = Turns.fold(messages, busy: thread.isBusy, keepTurn: keepTurn)
        let pictures = ThreadPictures(history.images)
        let pins = pictures.pinned(in: items)
        let paged = model.hasMessagePages && history.live != nil
        let canLoadMore = paged ? history.hasMore : thread.hasEarlier(than: detail.messages.first?.seq)
        // Paged: a chunk has been asked for, or is waiting for the list to
        // stop, and isn't shown yet.
        // The message the thread opened with stays open: it sets the thread up.
        let opening = FoldedMessage.openingSeq(messages, atStart: !canLoadMore)
        let loadingMore = paged ? (loadingChunk || heldPage != nil || heldChunk != nil) : loadingBefore == detail.messages.first?.seq
        return ScrollViewReader { proxy in
            ScrollView {
                // Not a LazyVStack. Opening a long thread left the screen blank
                // until a scroll, on the phone (1 Nov): a lazy stack guesses the
                // height of rows it hasn't built and works out which to build
                // from that, and these rows run from one line to several
                // screens. Here every row is measured, so the bottom anchor is
                // always on something real. A page is a few dozen rows once
                // folded, and pictures wait until they're on screen.
                VStack(alignment: .leading, spacing: 14) {
                    if canLoadMore {
                        EarlierButton(loading: loadingMore, fromMac: !paged) {
                            loadMore(thread, detail: detail, paged: paged)
                        }
                        // Scrolling up to it loads by itself, like any chat.
                        // Not on a short thread, where it's on screen at
                        // once and nobody asked. Rows, not messages: one long
                        // finished turn is dozens of messages folded into a
                        // line, and loading more threw the view off its reply.
                        // Not onAppear, which a VStack fires straight away
                        // wherever the row is.
                        .onScrollVisibilityChange { visible in
                            guard visible, items.count >= 20 else { return }
                            loadMore(thread, detail: detail, paged: paged)
                        }
                    }
                    // Another lab's review goes over its turn's reply, as on the Mac (backend API 76).
                    let reviewAt = thread.review == nil ? nil : LabReviewText.replySeq(in: messages, cardTurn: thread.cardTurn, items: items)
                    ForEach(items) { item in
                        switch item {
                        case let .message(message) where message.plan: PlanCard(message: message)
                        case let .message(message) where message.seq == reviewAt:
                            if let review = thread.review { ReviewRow(review: review, openThread: { pushThread($0) }) }
                            MessageView(message: message, pinned: pins.under[message.seq] ?? [], folds: message.folds && message.seq != opening)
                        case let .message(message):
                            MessageView(message: message, pinned: pins.under[message.seq] ?? [], folds: message.folds && message.seq != opening)
                        case let .tools(run): ToolRunView(items: run)
                        case let .worked(worked): WorkedView(worked: worked)
                        case let .gap(gap): NoteRow(gap: gap)
                        case let .reply(message): WokenByRow(message: message, unread: Turns.replyUnread(message, in: messages))
                        case let .note(note):
                            let pill = NotePill(note: note)
                            NoteRow(note: note,
                                    buttons: NoteButton.buttons(for: pill, note: note, in: messages, thread: model.shown(thread),
                                                                now: model.now, canSayShouldHaveShown: model.canSayShouldHaveShown,
                                                                canMove: model.canChangeThreadSettings)) { button in
                                // Move to… opens the composer's model picker; a
                                // pick there moves the thread as the chip's does.
                                if let change = button.change {
                                    model.change(thread.threadId, change)
                                } else if button == .moveTo {
                                    modelPickerShown = true
                                }
                            }
                        }
                    }
                    // The transcript can be tapped to put the reply keyboard away.
                    // Only the reply box answers this: a tap into a live page's
                    // own field mustn't take the focus from it.
                    .simultaneousGesture(TapGesture().onEnded {
                        UIApplication.shared.sendAction(#selector(PastingTextView.putKeyboardAway), to: nil, from: nil, for: nil)
                    })
                    ForEach(pins.trailing) { PinnedPicture(image: $0) }
                    let offline = model.offlineRunner(of: thread)
                    let shown = WaitingSends.shown(waiting + gone, messages: messages)
                    ForEach(shown) { send in
                        // Why they're waiting goes under the last one only, not repeated down the column.
                        WaitingMessageView(send: send, offlineRunner: offline, says: send.id == shown.last?.id,
                                           cancelling: cancelling.contains(send.id)) { cancel(send) }
                    }
                    if let pending = thread.pendingApproval {
                        PendingCard(threadId: thread.threadId, runnerId: thread.runnerId, pending: pending,
                                    plan: Plans.plan(for: pending, in: messages)) { sent = ($0, nil) }
                            // Its own state per question: a tapped button doesn't carry over to the next.
                            .id(pending.id)
                            .transition(Juice.cardGoes)
                    } else if thread.isBusy || (thread.working != nil && !asksShowing(thread)) {
                        WorkingLine(text: thread.working, since: thread.isBusy ? thread.turnStart() ?? (history.live != nil ? Turns.liveStart(messages) : nil) : nil)
                            .id("working:\(thread.status == .running)")
                    } else if let asks = thread.asks, !asks.isEmpty, showsAsks(thread) {
                        // A finished turn's card shows while its sub-agents
                        // still work, with their line above it, as on the Mac.
                        // The working line alone hid it on 26 Nov.
                        if let working = thread.working { WorkingLine(text: working) }
                        AsksCard(asks: asks, picks: $picks, note: $askNote, busy: sendingCard) {
                            sendCard(thread, lastSeq: messages.last?.seq)
                        }
                        .onChange(of: thread.asksSeq, initial: true) {
                            // A new card starts with nothing picked.
                            if pickedFor != thread.asksSeq { picks = [:]; askNote = ""; pickedFor = thread.asksSeq }
                        }
                        .transition(Juice.cardGoes)
                    } else if thread.waitingForRoom != nil, thread.archivedAt == nil, !InboxSections.isSnoozed(thread, now: model.now) {
                        Label(RowStatus.waitingForRoomBanner(thread, now: model.now), systemImage: "clock")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    } else if thread.waitingForNetwork != nil {
                        Label("Waiting for connection. Carries on by itself once it's back.", systemImage: "wifi.slash")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    } else if thread.status == .error {
                        Label("The last turn failed. Send a message to try again.", systemImage: "exclamationmark.triangle")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    } else if isDone(thread, messages: messages) {
                        // Ticked follow-ups go from the card's Send on their
                        // own; anything typed stays in the box for later.
                        // Already archived, its button takes it back to the inbox (26 Nov).
                        DoneCard(next: thread.next ?? [],
                                 nextPick: thread.nextPick, nextSuggested: thread.nextSuggestedIndex, looseEnds: thread.looseEnds ?? [],
                                 tasks: DoneTaskRows(strip: thread.doneTasks, pending: model.doneTaskTick(thread.threadId)),
                                 tasksBusy: model.doneTaskBusy(thread.threadId), tick: { model.tickDoneTask(thread.threadId, $0) },
                                 openThread: { pushThread($0) }, picked: $nextPicks, busy: sendingCard, archived: thread.archivedAt != nil) {
                            sendCard(thread, lastSeq: Turns.doneCardSeq(messages))
                        } archive: {
                            if thread.archivedAt != nil { change(.unarchive) } else { archive() }
                        }
                        // A local struct's trailing closures fill send and archive, so these go by name after.
                        .savingTasks(model.canSaveFollowUps(thread) ? { index in
                            let next = thread.next ?? []
                            guard next.indices.contains(index) else { return }
                            followUpToSave = FollowUpToSave(index: index, seq: Turns.doneCardSeq(messages), text: next[index])
                        } : nil, savedAs: savedFollowUps.seq == Turns.doneCardSeq(messages) ? savedFollowUps.rows : [:])
                        .carryingOn(explained: $nextExplains, start: model.canCarryOn(thread) ? { index in
                            carryOn(thread, card: Turns.doneCardSeq(messages), index: index)
                        } : nil, state: { index in
                            let next = thread.next ?? []
                            guard next.indices.contains(index) else { return .none }
                            let card = Turns.doneCardSeq(messages)
                            let state = model.carryOnState(CarryOnRow(threadId: thread.threadId, card: card, index: index, text: next[index]))
                            // Started from another device, or before the app was
                            // reopened: its note says which thread it's in.
                            guard state == .none || state == .started(nil), let made = Turns.startedRows(next, messages: messages, card: card)[index] else { return state }
                            return .started(made)
                        })
                        .onChange(of: Turns.doneCardSeq(messages), initial: true) {
                            // A new reply's card starts with nothing ticked.
                            if nextPickedFor != Turns.doneCardSeq(messages) { nextPicks = []; nextExplains = []; nextPickedFor = Turns.doneCardSeq(messages) }
                        }
                        .transition(Juice.cardGoes)
                    }
                    if let council = thread.council, thread.archivedAt == nil {
                        CouncilBarView(council: council) { await sendCouncil($0, to: thread) }
                    }
                    if let note = sentNote {
                        Text(note).font(.footnote).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .trailing)
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(.horizontal)
                .padding(.top, 8)
                // A tap opens or closes a row, which changes the height too:
                // older rows that went in without changing it (folded into a
                // line already there) mustn't take that for theirs.
                .simultaneousGesture(TapGesture().onEnded { prependedUntil = nil })
                // Only when the card changes: the rest of what comes in just appears.
                .animation(Juice.card, value: cardShowing(thread, messages: messages))
            }
            .defaultScrollAnchor(.bottom)
            .scrollPosition($scrollPosition)
            #if DEBUG
            // -ThreadbearScrollTop (debug builds): the parity run's second
            // look (scripts/parity/ios-shots.sh), for words a tall reply and
            // its card pushed off the top of the screen.
            .task {
                guard ProcessInfo.processInfo.arguments.contains("-ThreadbearScrollTop") else { return }
                // Again each second: a page of history landing late
                // scrolls back to the newest (the onChange below).
                for _ in 0..<30 {
                    try? await Task.sleep(for: .seconds(1))
                    scrollPosition.scrollTo(edge: .top)
                }
            }
            #endif
            .onScrollPhaseChange { _, phase in
                scrolling = phase.isScrolling
                guard !scrolling else { return }
                // The chunk first: it was asked for before the rows shown now,
                // and a page reaching further back would make it too late.
                if let held = heldChunk { putIn(chunk: held.page, before: held.before) }
                if let held = heldPage { putIn(held) }
            }
            // Older rows have gone in above: down by their height, so the rows
            // on screen stay put. By height rather than back to a row, as a
            // row can be cut in two by the page's edge and get a new id once
            // more of its turn comes, and a long one may be half on screen.
            // Only growth: if a turn folds below in the same moment and the
            // list comes out shorter, it stays where it is rather than going up.
            .onScrollGeometryChange(for: ScrollGeometry.self, of: { $0 }) { old, new in
                let grew = new.contentSize.height - old.contentSize.height
                guard let until = prependedUntil, grew != 0 else { return }
                prependedUntil = nil
                guard grew > 0, Date.now < until else { return }
                scrollPosition.scrollTo(y: new.contentOffset.y + new.contentInsets.top + grew)
            }
            // A backend before API 2: older text messages come in through
            // phone:thread, not as a page.
            .onChange(of: messages.first?.seq) { old, new in
                guard !paged, let old, let new, new < old else { return }
                prependedUntil = .now + 5
            }
            .scrollDismissesKeyboard(.interactively)
            // Swipe left for Forward (and right for Back before iOS 26).
            .pageSwipes()
            .environment(\.threadPictures, pictures)
            .environment(\.picturesWaitUntilSeen, true)
            .environment(\.threadLink) { url, seq in follow(url, from: seq, in: items) }
            .environment(\.buttonThreadId, threadId)
            .environment(\.prFacts, model.prFacts(threadId))
            .sheet(item: $workLink) { WorkingSheet(link: $0).environment(\.threadPictures, pictures) }
            .environment(\.openPlan) { planShown = $0 }
            .sheet(item: $planShown) { plan in
                let pending = thread.pendingApproval
                // Go ahead only on the card that waits on this very plan, when it can be allowed from here.
                let waitsOnIt = Plans.plan(for: pending, in: messages)?.seq == plan.seq
                PlanSheet(plan: plan, approvalId: waitsOnIt && Plans.canGoAhead(pending) ? pending?.id : nil, canSendBack: Plans.canSendBack(plan, pending: pending, in: messages)) { approvalId in
                    goAhead(approvalId)
                } sendBack: { text in
                    await send(text, to: thread)
                }
                .environment(\.threadPictures, pictures)
            }
            .onChange(of: messages.last?.seq) { proxy.scrollTo("bottom", anchor: .bottom) }
            // The first page takes over from phone:thread's newest text
            // messages, usually at a different height. Stay on the newest.
            .onChange(of: history.live != nil) { proxy.scrollTo("bottom", anchor: .bottom) }
            .safeAreaInset(edge: .bottom) {
                let shownThread = model.shown(thread)
                Composer(text: $draft, placeholder: composerPlaceholder(thread), links: thread.links ?? [],
                         modelContext: model.modelPickerContext(for: shownThread),
                         modelPending: model.isChangingSettings(thread.threadId),
                         canChangeModel: model.canChangeThreadSettings,
                         onTapModel: { modelPickerShown = true },
                         threadId: thread.id, provider: shownThread.provider,
                         running: thread.isBusy, stopping: model.isStopping(thread.threadId),
                         onStop: model.canStop ? { model.stop(threadId: thread.threadId) } : nil) { text, photos in
                    await send(text, photos: photos, to: thread)
                }
                // The turn is over (stopped, or finished first): Stop's spinner goes.
                .onChange(of: thread.isBusy) { _, busy in
                    if !busy { model.stopped(thread.threadId) }
                }
            }
        }
    }

    /// A link in a message. A work: link opens the turn's working over the
    /// thread with the step lit. The Mac opens it in place; on this small
    /// screen a sheet leaves your place in the reply alone. A review opens in
    /// its own sheet (on a backend from API 86; before that it says it opens
    /// on the Mac rather than doing nothing).
    private func follow(_ url: URL, from seq: Int?, in items: [ThreadItem]) -> OpenURLAction.Result {
        switch ThreadLinks.target(of: url) {
        case nil:
            // A relative link (`[plan](shorts-plan/candidates.md)`) is a
            // file in the thread's folder on the Mac; iOS can't open it.
            guard url.scheme != nil, !url.isFileURL else {
                model.report(TransportError.server("That file opens on the Mac."))
                return .handled
            }
            // A web page, or another app's link only once Mike says yes.
            return LinkGate.shared.decide(url)
        case let .thread(id):
            // Agents may give only the start of the id.
            pushThread(model.inbox.first { $0.threadId.hasPrefix(id) }?.threadId ?? id)
        case let .review(id):
            if model.hasDesignReviews { designReviewShown = DesignReviewTarget(id: id) }
            else { model.report(TransportError.server("That review opens on the Mac.")) }
        case let .button(id):
            // One partway through a line, drawn as a link (ReplyButtons.trailing
            // only takes the ones at the end). An id the row doesn't carry is
            // just its words.
            let buttons = (history.live != nil ? history.messages : detail?.messages ?? []).first { $0.seq == seq }?.buttons ?? []
            guard let button = buttons.first(where: { $0.id == id }) else { return .discarded }
            model.tap(button, in: threadId, pushThread: pushThread)
        case let .step(quote):
            guard let hit = ThreadLinks.find(quote: quote, from: seq, in: items) else { return .discarded }
            workLink = hit
        }
        return .handled
    }

    /// A follow-up saved as a task: its row says so for the card's life, and
    /// a note at the bottom says so for a moment.
    private func markSaved(_ followUp: FollowUpToSave, number: Int, project: String?) {
        var rows = savedFollowUps.seq == followUp.seq ? savedFollowUps.rows : [:]
        rows[followUp.index] = "Saved as #\(number)" + (project.map { " in \($0)" } ?? "")
        savedFollowUps = (followUp.seq, rows)
        let note = "Saved #\(number) to Backlog"
        savedToast = note
        Task {
            try? await Task.sleep(for: .seconds(2.5))
            if savedToast == note { savedToast = nil }
        }
    }

    /// "Waiting for the Mac" while a command sits in the queue, so a
    /// message sent with the lid shut doesn't look lost. From API 57 the
    /// waiting messages say that themselves, so this is only for a failure.
    private var sentNote: String? {
        guard let sent else { return nil }
        switch sent.status?.state {
        // An answer to a card is tracked here too, so a failure always shows.
        case .failed: return "Didn't go through: \(sent.status?.note ?? "the runner refused it")"
        case .done, .taken: return nil
        default:
            // Each waiting message says how it's getting on itself.
            if model.canSeeWaiting { return nil }
            guard let thread = detail?.thread, let name = model.offlineRunner(of: thread) else { return "Sending…" }
            return "Waiting for \(name) to come back"
        }
    }

    /// Says the runner's offline before anything's typed, so it's no
    /// surprise that the message waits.
    private func composerPlaceholder(_ thread: PhoneThread) -> String {
        if let name = model.offlineRunner(of: thread) { return "\(name) is offline, this will wait" }
        return thread.isBusy ? "Steer the agent" : "Reply"
    }

    private func followWaiting() async {
        guard model.canSeeWaiting, let backend = model.backend else { waiting = []; return }
        do {
            for try await list in backend.waiting(threadId) {
                // Off the list: done, failed, or cancelled from another phone.
                // One being cancelled here is this phone's own doing.
                let left = waiting.filter { old in !list.contains { $0.id == old.id } && !cancelling.contains(old.id) }
                // Kept in place while settle() finds out which, so it doesn't blink out.
                gone += left.map { var s = $0; s.state = .taken; return s }
                waiting = list
                for send in left { Task { await settle(send) } }
            }
        } catch {
            model.report(error)
        }
    }

    /// How a send that's left the waiting list ended. Done: it stays faded
    /// until its message is in the transcript. Failed after the runner took
    /// it (a photo it couldn't fetch, the thread gone): say why and put the
    /// words back in the box, rather than letting it vanish.
    private func settle(_ send: WaitingSend) async {
        var status: CommandStatus?
        if let backend = model.backend {
            do {
                for try await value in backend.command(send.commandId) { status = value; break }
            } catch {}
        }
        if status?.state == .failed {
            gone.removeAll { $0.id == send.id }
            // Refused after the runner took it: a card it answered comes back.
            answeredAsks = nil
            answeredDone = nil
            guard status?.note != "Cancelled" else { return }
            // The last one sent from here already says so under the transcript.
            if sent?.id != send.commandId {
                model.report(TransportError.server("Didn't go through: \(status?.note ?? "the runner refused it")"))
            }
            if draft.isEmpty { draft = send.text }
            return
        }
        // Done (or unreadable, pruned while the phone was away): until its
        // message is in the transcript, which takes it out of `shown` first.
        try? await Task.sleep(for: .seconds(30))
        gone.removeAll { $0.id == send.id }
    }

    /// Takes a waiting message back. Its words go back in the box if that's
    /// empty, so a change of mind is an edit rather than typing it again.
    private func cancel(_ send: WaitingSend) {
        guard let backend = model.backend, !cancelling.contains(send.id) else { return }
        cancelling.insert(send.id)
        Task {
            defer { cancelling.remove(send.id) }
            do {
                if try await backend.cancel(send.commandId) {
                    // Gone from the list straight away rather than on the next update.
                    waiting.removeAll { $0.id == send.id }
                    if sent?.id == send.commandId { sent = nil }
                    // Taken back, so a card it answered is there again.
                    answeredAsks = nil
                    answeredDone = nil
                    if draft.isEmpty { draft = send.text }
                } else {
                    model.report(TransportError.server("Too late to cancel: it's already gone to the Mac."))
                }
            } catch {
                model.report(error)
            }
        }
    }

    @ToolbarContentBuilder private func menu(_ thread: PhoneThread) -> some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            Menu {
                if thread.archivedAt != nil {
                    Button { change(.unarchive) } label: { Label("Back to the inbox", systemImage: "tray.and.arrow.up") }
                } else {
                    if thread.snoozedUntil != nil || thread.snoozedUntilRestart == true {
                        Button { change(.wake) } label: { Label("Wake", systemImage: "sun.max") }
                    } else {
                        Button { hibernateTarget = thread } label: { Label("Hibernate…", systemImage: "moon.zzz") }
                    }
                    Button { archive() } label: { Label("Archive", systemImage: "archivebox") }
                    if model.canStar {
                        let starred = thread.starredAt != nil
                        Button { change(.star(!starred)) } label: {
                            Label(starred ? "Remove Star" : "Star", systemImage: starred ? "star.slash" : "star")
                        }
                    }
                }
                Section {
                    Button { renameTarget = thread } label: { Label("Rename…", systemImage: "pencil") }
                    if model.canShare {
                        Button { shareShown = true } label: {
                            if thread.share?.isOn == true {
                                Label("Shared by Link…", systemImage: "link")
                            } else {
                                Label("Share…", systemImage: "square.and.arrow.up")
                            }
                        }
                    }
                    // To point another thread at this one: pasted into a
                    // message here or on the Mac, it goes in as a link to it.
                    Button { UIPasteboard.general.string = thread.threadId } label: { Label("Copy Thread ID", systemImage: "number") }
                }
                Section {
                    Label(thread.cwd, systemImage: "folder")
                    Label([thread.accountId, thread.model].compactMap { $0 }.joined(separator: " · "), systemImage: "person.crop.circle")
                    if let cost = thread.costUsd, cost > 0 {
                        Label(String(format: "$%.2f so far", cost), systemImage: "dollarsign.circle")
                    }
                }
            } label: {
                Image(systemName: "ellipsis.circle")
            }
        }
    }

    private func follow() async {
        guard let backend = model.backend else { return }
        // A thread made from the phone can open a moment before the Mac has
        // written its row. Until it's been seen once, "not found" means "not
        // yet": ask again each second for a while before calling it gone.
        var waited = 0
        do {
            while !Task.isCancelled {
                for try await value in backend.thread(threadId) {
                    if value == nil, detail == nil, waited < 15 { continue }
                    detail = value
                    loaded = true
                    if markSeenGate.shouldSend(for: value?.thread) {
                        // Opening it reads it, as on the Mac. Once per visit, so a
                        // reply arriving while it's open is read too but not spammed.
                        _ = try? await backend.update(threadId: threadId, change: .markSeen)
                    }
                }
                guard !loaded else { return }
                waited += 1
                try? await Task.sleep(for: .seconds(1))
            }
        } catch {
            model.report(error)
        }
    }

    /// API 2: the thread's newest `firstPage` messages, live from Convex.
    /// Only those: a live query reads its whole page again for each new
    /// message, so older rows come once each in chunks (loadChunk).
    private func followMessages() async {
        guard model.hasMessagePages, let backend = model.backend else { return }
        do {
            for try await value in backend.messages(threadId, limit: ThreadView.firstPage, notes: model.hasLoginNotes) { receive(value) }
        } catch {
            model.report(error)
        }
    }

    /// The page reaching further back than the rows shown (big rows above
    /// its byte cap that got smaller) puts rows in above. Those wait while
    /// the list is moving, as a chunk does: a scroll made mid-flick to keep
    /// the place is ignored. The rows already shown keep up meanwhile.
    private func receive(_ value: MessagePage) {
        guard let shown = history.firstSeq, let first = value.messages.first?.seq, first < shown else {
            heldPage = nil
            history.takeLive(value)
            return
        }
        if scrolling {
            heldPage = value
            history.takeLive(MessagePage(messages: value.messages.filter { $0.seq >= shown }, hasMore: true, images: value.images.filter { $0.seq >= shown }))
        } else {
            putIn(value)
        }
    }

    private func putIn(_ value: MessagePage) {
        heldPage = nil
        prependedUntil = .now + 5
        history.takeLive(value)
    }

    /// API 37: pictures of rows read once. A picture can finish uploading
    /// after its row went into a chunk or slid off the live page, and neither
    /// is read again. This re-runs only when a picture row changes.
    private func followLateImages() async {
        guard let from = history.lateImagesFrom, let backend = model.backend,
              model.isFake || (model.apiVersion ?? 0) >= BackendCompatibility.imagesAPIVersion else { return }
        do {
            for try await images in backend.images(threadId, from: from) { history.takeLateImages(images) }
        } catch {
            model.report(error)
        }
    }

    /// Older rows than the live page holds, read once (MessageHistory).
    private func loadChunk(before seq: Int) {
        guard let backend = model.backend else { return }
        loadingChunk = true
        Task {
            defer { loadingChunk = false }
            do {
                let chunk = try await backend.olderMessages(threadId, beforeSeq: seq, limit: ThreadView.morePerPage, notes: model.hasLoginNotes)
                if scrolling { heldChunk = (chunk, seq) } else { putIn(chunk: chunk, before: seq) }
            } catch {
                model.report(error)
            }
        }
    }

    private func putIn(chunk: MessagePage, before seq: Int) {
        heldChunk = nil
        if history.takeOlder(chunk, before: seq) { prependedUntil = .now + 5 }
    }

    /// Older messages: from API 2 a chunk from Convex (works with the Mac
    /// asleep); before that, the runner pages them in.
    private func loadMore(_ thread: PhoneThread, detail: ThreadDetail, paged: Bool) {
        if paged {
            guard heldPage == nil, heldChunk == nil, !loadingChunk, let before = history.nextBefore else { return }
            loadChunk(before: before)
        } else {
            loadEarlier(thread, before: detail.messages.first?.seq)
        }
    }

    private func followCommand() async {
        guard let id = sent?.id, let backend = model.backend else { return }
        do {
            for try await status in backend.command(id) {
                guard sent?.id == id else { return }
                sent?.status = status
                if status?.state == .failed {
                    // Its card comes back, with why under it.
                    answeredAsks = nil
                    answeredDone = nil
                }
                if status?.state == .done || status?.state == .taken { sent = nil; return }
            }
        } catch {}
    }

    /// Nothing's on its way that would replace a card. A refused one doesn't
    /// count: it says why under the transcript, and the card's there to try again.
    private var nothingOnItsWay: Bool {
        (sent == nil || sent?.status?.state == .failed) && waiting.isEmpty
    }

    private func showsAsks(_ thread: PhoneThread) -> Bool {
        nothingOnItsWay && (answeredAsks == nil || answeredAsks != thread.asksSeq)
    }

    /// An idle thread's card of asks is up (its sub-agents may still be working).
    private func asksShowing(_ thread: PhoneThread) -> Bool {
        !(thread.asks ?? []).isEmpty && showsAsks(thread)
    }

    /// A finished turn that needs nothing from Mike: the done card's place.
    private func isDone(_ thread: PhoneThread, messages: [PhoneMessage]) -> Bool {
        thread.status == .idle && !thread.needsYou && thread.archivedAt == nil && thread.working == nil
            // Waiting on its own work isn't done, as on the Mac.
            && thread.wait?.section != .running
            && Turns.lastShown(messages)?.role == .assistant && nothingOnItsWay
            && (answeredDone == nil || answeredDone != Turns.doneCardSeq(messages))
    }

    /// Which card is showing, so it's only that changing that animates.
    private func cardShowing(_ thread: PhoneThread, messages: [PhoneMessage]) -> String {
        if let pending = thread.pendingApproval { return pending.id }
        if thread.isBusy { return "working" }
        if asksShowing(thread) { return "asks" }
        if thread.working != nil { return "working" }
        return isDone(thread, messages: messages) ? "done" : "none"
    }

    /// A tap on a card of asks' answer, or Send on either card. Spinning from
    /// the tap, and a single ask's chip goes back if it couldn't be sent.
    private func sendCard(_ thread: PhoneThread, lastSeq: Int?) {
        guard !sendingCard else { return }
        sendingCard = true
        Task {
            // No deadline here, unlike an approval: a second tap after one
            // would send the message twice, as nothing on the backend joins
            // them up. Leaving the thread and coming back resets it.
            defer { sendingCard = false }
            if await send("", to: thread) {
                answeredAsks = thread.asksSeq
                answeredDone = lastSeq
                answeredCommand = sent?.id
            } else if thread.asks?.count == 1 {
                picks = [:]
            }
        }
    }

    /// Start it in a new thread on a done card row: off the next message as
    /// it's sent, so it never goes with it too; back on only if the runner
    /// refuses, and only while it's still this card.
    private func carryOn(_ thread: PhoneThread, card: Int?, index: Int) {
        let next = thread.next ?? []
        guard next.indices.contains(index) else { return }
        let ours = nextPickedFor == card
        let taken = ours ? CarryOnTaken.take(index, picked: &nextPicks, explained: &nextExplains) : nil
        let pickOne = thread.nextPick == "one" && next.count > 1
        let started = model.carryOn(CarryOnRow(threadId: thread.threadId, card: card, index: index, text: next[index])) {
            guard let taken, nextPickedFor == card else { return }
            taken.restore(picked: &nextPicks, explained: &nextExplains, pickOne: pickOne)
        }
        if !started, let taken { taken.restore(picked: &nextPicks, explained: &nextExplains, pickOne: pickOne) }
    }

    /// Sends what's typed, with any answers picked on the card of asks
    /// before it (the Mac's one message: each picked ask, then the rest),
    /// or the follow-ups ticked on the done card.
    private func send(_ text: String, photos: [PickedPhoto] = [], to thread: PhoneThread) async -> Bool {
        let pairingEpoch = model.currentPairingEpoch
        guard model.liveBackend(forPairing: pairingEpoch) != nil else { return false }
        let asks = thread.asks ?? []
        let answers = AskAnswer.answers(asks: asks, picks: picks).map(\.answer)
        let next = thread.next ?? []
        // Only while the card they were ticked on is the last reply's.
        let lastSeq = Turns.doneCardSeq(history.live?.messages ?? detail?.messages ?? [])
        let followUps = nextPickedFor == lastSeq ? next.indices.filter { nextPicks.contains($0) }.map { next[$0] } : []
        let explain = nextPickedFor == lastSeq ? next.indices.filter { nextExplains.contains($0) }.map { next[$0] } : []
        // The card's Add details, then what's typed in the composer.
        let parts: [String] = [askNote, text].map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        let extra: String = parts.filter { !$0.isEmpty }.joined(separator: "\n\n")
        let message = !followUps.isEmpty || !explain.isEmpty ? AskAnswer.followUpMessage(followUps, explain: explain, extra: text)
            : answers.isEmpty ? text : AskAnswer.message(asks: asks, picks: picks, extra: extra)
        guard !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !photos.isEmpty else { return false }
        do {
            let (images, videos) = try await model.upload(photos, forPairing: pairingEpoch)
            guard let backend = model.liveBackend(forPairing: pairingEpoch) else { throw TransportError.server("Not connected.") }
            let id = try await backend.send(threadId: thread.threadId, text: message, answers: answers, images: images, videos: videos)
            guard !Task.isCancelled, model.currentPairingEpoch == pairingEpoch else { return false }
            model.sent(photos)
            sent = (id, nil)
            picks = [:]
            if !answers.isEmpty { askNote = "" }
            nextPicks = []
            nextExplains = []
            return true
        } catch is CancellationError {
            return false
        } catch {
            guard !Task.isCancelled, model.currentPairingEpoch == pairingEpoch else { return false }
            model.report(error)
            return false
        }
    }

    /// Finish now or Stop on the council's stage bar: its message, as typing it would send.
    private func sendCouncil(_ press: PhoneCouncil.Press, to thread: PhoneThread) async -> Bool {
        let pairingEpoch = model.currentPairingEpoch
        guard let backend = model.liveBackend(forPairing: pairingEpoch) else { return false }
        do {
            let id = try await backend.send(threadId: thread.threadId, text: press.command)
            guard !Task.isCancelled, model.currentPairingEpoch == pairingEpoch else { return false }
            sent = (id, nil)
            return true
        } catch {
            guard !Task.isCancelled, model.currentPairingEpoch == pairingEpoch else { return false }
            model.report(error)
            return false
        }
    }

    /// Go ahead on a waiting plan from its sheet: Allow on its card, as the
    /// card's own button does, spinning until the card goes.
    private func goAhead(_ approvalId: String) {
        let threadId = threadId
        _ = model.answerCard(approvalId, choice: ApprovalOption.allow.rawValue, send: { backend in
            try await backend.respond(threadId: threadId, approvalId: approvalId, decision: .allow)
        }, sent: { sent = ($0, nil) })
    }

    private func loadEarlier(_ thread: PhoneThread, before seq: Int?) {
        guard let seq, let backend = model.backend, loadingBefore != seq else { return }
        loadingBefore = seq
        Task {
            do {
                let id = try await backend.loadEarlier(threadId: thread.threadId, beforeSeq: seq)
                // The messages turn up in the thread's own query; this only
                // watches for a failure, or the Mac being asleep.
                for try await status in backend.command(id) {
                    if status?.state == .failed {
                        model.report(TransportError.server(status?.note ?? "The Mac couldn't send older messages."))
                        loadingBefore = nil
                        return
                    }
                    if status?.state == .done { break }
                }
            } catch {
                model.report(error)
            }
            // Done (or gone): if nothing older arrived, let it be tapped again.
            try? await Task.sleep(for: .seconds(2))
            if loadingBefore == seq { loadingBefore = nil }
        }
    }

    /// Back to the inbox, where the thread's row slides away.
    private func archive() {
        model.archive(threadId, leavingThread: true)
        dismiss()
    }

    /// Shown at once (AppModel.shown), back with why if it's refused.
    private func change(_ change: ThreadChange) {
        model.change(threadId, change)
    }
}

/// At the top of a thread: older messages, from Convex (API 2) or from the
/// Mac on request (before).
struct EarlierButton: View {
    @Environment(AppModel.self) private var model
    var loading: Bool
    var fromMac = true
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                if loading { ProgressView().controlSize(.small) }
                Text(loading ? (fromMac && model.offlineText != nil ? "Waiting for the Mac to wake up" : "Loading…") : "Load earlier messages")
            }
            .font(.footnote)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 6)
        }
        .buttonStyle(.borderless)
        .disabled(loading)
    }
}

/// A message the runner hasn't taken yet: the bubble dimmed, and under it
/// why it's waiting and a Cancel while it can still be stopped.
struct WaitingMessageView: View {
    var send: WaitingSend
    var offlineRunner: String?
    /// Whether the line says why it's waiting (the last one), or only has its Cancel.
    var says = true
    var cancelling: Bool
    var cancel: () -> Void

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            MessageView(message: PhoneMessage(seq: -1, role: .user, text: text, at: Date(timeIntervalSince1970: send.createdAt / 1000)))
                .opacity(0.55)
            HStack(spacing: 5) {
                if says || !send.canCancel {
                    Image(systemName: offlineRunner != nil && send.canCancel ? "clock" : "arrow.up.circle")
                    Text(WaitingSends.note(send, offlineRunner: offlineRunner))
                    if send.canCancel { Text("·") }
                }
                if send.canCancel {
                    if cancelling {
                        ProgressView().controlSize(.mini)
                    } else {
                        Button("Cancel", action: cancel)
                            .buttonStyle(.borderless)
                            // The one thing on the line to tap.
                            .foregroundStyle(.tint)
                            .accessibilityHint("Takes this message back before it's sent")
                    }
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }

    private var text: String { WaitingSends.mirrored(send) }
}

struct MessageView: View {
    var message: PhoneMessage
    /// Pictures the agent pinned during the turn this replies to.
    var pinned: [MessageImage] = []
    /// A schedule's or another thread's message, not the thread's opening
    /// one: one line until tapped open (FoldedMessageLine).
    var folds = false
    @State private var open = false
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.displayScale) private var displayScale
    @Environment(\.threadPictures) private var pictures
    @Environment(\.prFacts) private var prFacts

    var body: some View {
        switch message.role {
        case .user where folds && message.isFromSchedule:
            // A schedule's: a blue "Scheduled message" pill on a line, like a
            // note's, that opens into a note's box with the message in it
            // (Mike, 19 Dec 2026, option A of review 8e97aa7f).
            NoteRow(scheduled: message)
        case .user where folds && !open:
            FoldedMessageLine(message: message) { open = true }
        case .user where message.agentHeader != nil:
            AgentMessageCard(header: message.agentHeader!, seq: message.seq, fold: folds ? { open = false } : nil)
        case .user where message.scheduledCard != nil:
            ScheduledMessageCard(card: message.scheduledCard!, seq: message.seq, fold: folds ? { open = false } : nil)
        case .user:
            VStack(alignment: .trailing, spacing: 4) {
                // The photos he sent, over his words as the Mac shows them,
                // from the copies the runner put up for his website (Mike,
                // 8 Nov: a bare "[2 pictures]" looked like they'd been lost).
                ForEach(pictures.pasted(seq: message.seq)) { image in
                    if let url = URL(string: image.url) {
                        ReplyPicture(url: url, alt: "", width: image.width, height: image.height, tallest: 220, alignment: .trailing)
                    }
                }
                if !shownText.isEmpty {
                    userText
                        .textSelection(.enabled)
                        .onAppear { prFacts?.want(CardMentions.find(in: shownText).compactMap { $0.pr?.url }) }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(BubbleBackground().clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous)))
                }
                // Drafts he changed on the Mac, sent on the end of his words:
                // a chip each, opening to the draft he sent.
                ForEach(Array(edited.drafts.enumerated()), id: \.offset) { _, draft in
                    EditedDraftChip(draft: draft)
                }
                if message.origin == "phone" {
                    PhoneMark()
                } else if let origin = originText {
                    Text(origin).font(.caption2).foregroundStyle(.tertiary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
            .padding(.leading, 40)
        case .assistant:
            VStack(alignment: .leading, spacing: 8) {
                MarkdownText(message.text, seq: message.seq, buttons: message.buttons)
                    .textSelection(.enabled)
                ForEach(pinned) { PinnedPicture(image: $0) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        case .tool:
            ToolRunView(items: [message])
        // Drawn by the thread as an item of its own (ThreadItem.note); here
        // only if one is ever handed a message view.
        case .note:
            NoteRow(note: message)
        }
    }

    /// An answer to a review reads as the Mac shows it: the review's icon
    /// and title small, then what he picked and his notes (Mike, 29 Oct).
    @ViewBuilder private var userText: some View {
        if let review = ReviewAnswer.parse(edited.words) {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(review.lines.enumerated()), id: \.offset) { i, line in
                    VStack(alignment: .leading, spacing: 2) {
                        // The same symbol as the Mac's review card and button.
                        // A reply under its pick has no label of its own.
                        if i == 0 || !line.label.isEmpty {
                            (i == 0 ? Text("\(Image(systemName: "rectangle.on.rectangle")) \(line.label)") : Text(line.label))
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                        Text(line.text)
                    }
                }
            }
        } else if let answers = message.answers, let extra = AskAnswer.extra(text: shownText, answers: answers) {
            // Answers to the card's asks read as the Mac shows them: each
            // question small and quiet, the pick as his words, then anything
            // else he wrote (Mike, 18 Nov: the phone showed them as one run).
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(answers.enumerated()), id: \.offset) { _, answer in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(answer.action).font(.footnote).foregroundStyle(.secondary)
                        Text(answer.answer)
                    }
                }
                if !extra.isEmpty { withChips(extra) }
            }
        } else {
            withChips(shownText)
        }
    }

    /// Words with their [Picture N] markers as chips, as the Mac draws them.
    private func withChips(_ text: String) -> Text {
        PhotoChip.text(text, font: .preferredFont(forTextStyle: .body), traits: UITraitCollection { traits in
            traits.userInterfaceStyle = colorScheme == .dark ? .dark : .light
            traits.displayScale = displayScale
        }, prs: prFacts?.known ?? [:])
    }

    /// Without the "[2 pictures]" line once the photos are over it.
    /// His words and the drafts he changed (`DraftBlock.splitEdited`).
    private var edited: (words: String, drafts: [DraftBlock]) {
        DraftBlock.splitEdited(message.text) ?? (message.text, [])
    }

    private var shownText: String { pictures.words(of: edited.words, seq: message.seq) }

    private var originText: String? {
        switch message.origin {
        case "runner": "From the runner"
        default: nil
        }
    }
}

/// A message a schedule sent: the same quiet card, a clock with the
/// schedule's name and when it runs on top, then its words as a reply's
/// (code blocks and all), not his bubble with the raw `[Scheduled: ...]`
/// line (Mike, 20 Nov).
struct ScheduledMessageCard: View {
    var card: (label: String, body: String)
    var seq: Int
    /// Opened from its folded line: the top line folds it again.
    var fold: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            CardTopLine(fold: fold) {
                Label {
                    Text(card.label).lineLimit(2)
                } icon: {
                    Image(systemName: "clock")
                }
            }
            if !card.body.isEmpty {
                MarkdownText(card.body, seq: seq)
                    .textSelection(.enabled)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Look.tile.opacity(0.5), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Look.tile))
    }
}

/// A message an agent wrote, not Mike: another thread's (its send_message
/// or create_thread) or this thread's own before a move. Full width in a
/// quiet card with who sent it on top, as the Mac draws it, so it never
/// reads as his bubble.
struct AgentMessageCard: View {
    var header: AgentHeader
    var seq: Int
    /// Opened from its folded line: the top line folds it again.
    var fold: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            CardTopLine(fold: fold) {
                Label {
                    Text(from).lineLimit(2)
                } icon: {
                    Image(systemName: header.movedTo == nil ? "arrow.turn.down.right" : "folder")
                }
            }
            let body = header.body.trimmingCharacters(in: .whitespacesAndNewlines)
            if !body.isEmpty {
                MarkdownText(body, seq: seq)
                    .textSelection(.enabled)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Look.tile.opacity(0.5), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Look.tile))
    }

    private var from: String {
        if let folder = header.movedTo {
            return "Left by this thread's agent when it moved to \((folder as NSString).abbreviatingWithTildeInPath)"
        }
        return "From the agent in \(header.title.isEmpty ? header.threadId : header.title)"
    }
}

/// A schedule's or agent's card's top line: quiet, and with `fold` a
/// button with a chevron that folds the card back to its line.
private struct CardTopLine<Content: View>: View {
    var fold: (() -> Void)?
    @ViewBuilder var content: Content

    var body: some View {
        Group {
            if let fold {
                Button(action: fold) {
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        content
                        Image(systemName: "chevron.down").imageScale(.small).foregroundStyle(.tertiary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint("Folds it to one line")
            } else {
                content
            }
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
    }
}

/// A message from another thread's agent, folded to one line (Mike, 3 Dec
/// 2026, as on the Mac: threads briefing each other each ran a card tall).
/// The arrow and the sending thread, kept whole up to 40% of the line; then
/// its gist (its first sentence), truncating; then a chevron. A tap opens
/// the card, whose top line folds it again. `PhoneMessage.folds` says which
/// messages fold; a schedule's folds to a pill instead (NoteRow).
struct FoldedMessageLine: View {
    var message: PhoneMessage
    var open: () -> Void

    var body: some View {
        Button(action: open) {
            FoldedLineLayout {
                Image(systemName: "arrow.turn.down.right")
                    .imageScale(.small)
                    .foregroundStyle(.tertiary)
                Text(senderName)
                    .lineLimit(1)
                    .foregroundStyle(.tint)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Color.accentColor.opacity(0.16), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                Text(message.gist).lineLimit(1).foregroundStyle(.secondary)
                Image(systemName: "chevron.right").imageScale(.small).foregroundStyle(.tertiary)
            }
            .font(.footnote)
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityHint("Shows the whole message")
    }

    private var senderName: String {
        guard let header = message.agentHeader else { return "" }
        return header.title.isEmpty ? header.threadId : header.title
    }
}

/// The folded line's four parts in a row: the icon, the sender at its own
/// width up to 40% of the line, the gist in what's left (truncating), and
/// the chevron, each centred on the line.
private struct FoldedLineLayout: Layout {
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let widths = self.widths(proposal.width, subviews)
        let height = zip(subviews, widths).map { $0.sizeThatFits(ProposedViewSize(width: $1, height: nil)).height }.max() ?? 0
        return CGSize(width: proposal.width ?? (widths.reduce(0, +) + gaps(subviews.count)), height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        for (i, (view, width)) in zip(subviews, widths(bounds.width, subviews)).enumerated() {
            view.place(at: CGPoint(x: x, y: bounds.midY), anchor: .leading, proposal: ProposedViewSize(width: width, height: nil))
            x += width + gap(after: i, of: subviews.count)
        }
    }

    private func gap(after i: Int, of count: Int) -> CGFloat { i == count - 1 ? 0 : i == count - 2 ? 4 : 6 }
    private func gaps(_ count: Int) -> CGFloat { (0..<count).map { gap(after: $0, of: count) }.reduce(0, +) }

    private func widths(_ available: CGFloat?, _ subviews: Subviews) -> [CGFloat] {
        let ideal = subviews.map { $0.sizeThatFits(.unspecified).width }
        guard let available, subviews.count == 4 else { return ideal }
        let sender = min(ideal[1], available * 0.4)
        let gist = max(0, min(ideal[2], available - ideal[0] - sender - ideal[3] - gaps(4)))
        return [ideal[0], sender, gist, ideal[3]]
    }
}

/// Under a message sent from the iPhone app: a small phone in place of a
/// line of text, as on the Mac, that says what it means when tapped.
private struct PhoneMark: View {
    @State private var showing = false

    var body: some View {
        Button { showing = true } label: {
            Image(systemName: "iphone")
                .font(.caption2)
                .foregroundStyle(.tertiary)
                .padding(6)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(-6)
        .accessibilityLabel("Sent from the iPhone app")
        .popover(isPresented: $showing) {
            Text("Sent from the iPhone app")
                .font(.footnote)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .presentationCompactAdaptation(.popover)
        }
    }
}

/// Tool calls between two messages: up to three as small lines, more folded
/// into "12 tool calls" that opens to them. What they printed stays on the Mac.
struct ToolRunView: View {
    var items: [PhoneMessage]
    @State private var open = false
    @Environment(\.litStep) private var litStep

    var body: some View {
        if items.count <= 3 {
            lines
        } else {
            DisclosureGroup(isExpanded: $open) {
                lines.padding(.top, 4)
            } label: {
                Text("\(items.count) tool calls")
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
            .tint(.secondary)
            .onChange(of: litStep, initial: true) {
                if items.contains(where: { $0.seq == litStep }) { open = true }
            }
        }
    }

    private var lines: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(items) { item in
                Label {
                    Text(item.text).lineLimit(1).truncationMode(.middle)
                } icon: {
                    Image(systemName: Self.symbol(item.toolKind)).imageScale(.small)
                }
                .font(.footnote)
                .foregroundStyle(.secondary)
                .step(item.seq)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    static func symbol(_ kind: String?) -> String {
        switch kind {
        case "command": "terminal"
        case "read": "doc.text"
        case "edit", "write": "pencil"
        case "search": "magnifyingglass"
        case "web": "globe"
        case "task": "person.2"
        default: "wrench.and.screwdriver"
        }
    }
}

/// Assistant text, block by block from ThreadbearKit's MarkdownBlock, so
/// paragraphs, lists, tables, quotes and code keep their shape as on the
/// Mac; inline markdown inside each.
struct MarkdownText: View {
    let blocks: [MarkdownBlock]
    /// The message's seq, which says which upload a picture's address means.
    var seq: Int?
    /// The reply buttons the message links (backend API 59). Nil: its button
    /// links are just their titles.
    var buttons: [MessageButton]?
    @Environment(\.threadPictures) private var pictures
    @Environment(\.threadLink) private var threadLink

    init(_ text: String, seq: Int? = nil, buttons: [MessageButton]? = nil) {
        blocks = MarkdownBlock.parse(text)
        self.seq = seq
        self.buttons = buttons
    }

    init(blocks: [MarkdownBlock], seq: Int? = nil, buttons: [MessageButton]? = nil) {
        self.blocks = blocks
        self.seq = seq
        self.buttons = buttons
    }

    /// A line's words, then the buttons it ends with as real buttons. A
    /// button link whose id the row doesn't carry is its title, as text.
    @ViewBuilder private func line(_ written: String) -> some View {
        let text = ReplyButtons.unlinking(written, except: Set((buttons ?? []).map(\.id)))
        let split = ReplyButtons.trailing(in: text)
        if split.links.isEmpty {
            LinkedText(Self.inline(text))
        } else {
            VStack(alignment: .leading, spacing: 6) {
                if !split.text.isEmpty { LinkedText(Self.inline(split.text)) }
                FlowLayout(spacing: 6) {
                    ForEach(split.links, id: \.id) { link in
                        if let button = buttons?.first(where: { $0.id == link.id }) {
                            ReplyButtonPill(button: button)
                        }
                    }
                }
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                view(for: block)
            }
        }
        .environment(\.openURL, OpenURLAction { threadLink($0, seq) })
    }

    @ViewBuilder private func view(for block: MarkdownBlock) -> some View {
        switch block {
        case let .paragraph(text):
            line(text)
        case let .heading(level, text):
            LinkedText(Self.inline(text)).font(level <= 2 ? .headline : .subheadline.weight(.semibold))
        case let .listItem(text, marker, depth, task):
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                if let task {
                    Image(systemName: task ? "checkmark.square" : "square").foregroundStyle(.secondary)
                } else {
                    Text(marker).foregroundStyle(.secondary).monospacedDigit()
                }
                line(text)
            }
            .padding(.leading, CGFloat(depth) * 18)
        case let .code(text, language):
            CodeBlockView(code: text, language: language)
        case let .rich(kind, source):
            RichBlockView(kind: kind, source: source)
        case let .draft(draft):
            DraftBlockView(draft: draft)
        case let .quote(inner):
            MarkdownText(blocks: inner, seq: seq, buttons: buttons)
                .foregroundStyle(.secondary)
                .padding(.leading, 12)
                .overlay(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 1.5).fill(.quaternary).frame(width: 3)
                }
        case .rule:
            Divider().padding(.vertical, 4)
        case let .table(header, alignments, rows):
            MarkdownTable(header: header, alignments: alignments, rows: rows)
        case let .image(alt, src):
            if let image = pictures.image(src: src, seq: seq), image.isPage, let url = URL(string: image.url) {
                LivePageCard(url: url, title: alt)
            } else if let image = pictures.image(src: src, seq: seq), let url = URL(string: image.url) {
                ReplyPicture(url: url, alt: alt, width: image.width, height: image.height)
            } else if let url = ThreadPictures.webLink(src) {
                // Never fetched here: a link, like any other in the reply
                // (Daybreak findings 129 and 133).
                WebPictureLink(alt: alt, url: url)
            } else {
                PictureOnMac(alt: alt)
            }
        }
    }

    static func inline(_ text: String) -> AttributedString {
        (try? AttributedString(markdown: ThreadLinks.escapeDestinations(text), options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text)
    }
}

/// A turn's working, from a work: link: scrolled to the step, which lights up
/// for a moment.
private struct WorkingSheet: View {
    let link: ThreadLinks.Hit
    @State private var lit: Int?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView {
                    WorkedItems(worked: link.turn)
                        .padding()
                }
                .task {
                    guard let step = link.step else { return }
                    lit = step
                    // Once a folded run of tool calls has opened for it.
                    try? await Task.sleep(for: .milliseconds(150))
                    proxy.scrollTo(StepID(seq: step), anchor: .center)
                    try? await Task.sleep(for: .seconds(2))
                    withAnimation(.easeOut(duration: 0.6)) { lit = nil }
                }
            }
            .navigationTitle(link.turn.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .environment(\.litStep, lit)
    }
}

/// A step of a turn's working as a work: link finds it.
private struct StepID: Hashable { var seq: Int }

extension View {
    /// Marks a line of a turn's working as step `seq`, for a work: link to
    /// scroll to and light up.
    func step(_ seq: Int) -> some View { modifier(StepLine(seq: seq)) }
}

private struct StepLine: ViewModifier {
    let seq: Int
    @Environment(\.litStep) private var litStep

    func body(content: Content) -> some View {
        content
            .id(StepID(seq: seq))
            .background {
                // Past the text's edges, so the words don't touch the colour.
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(.tint)
                    .opacity(litStep == seq ? 0.25 : 0)
                    .padding(.horizontal, -6)
                    .padding(.vertical, -3)
            }
    }
}

extension EnvironmentValues {
    /// What a tap on a link in message `seq` does, set by the open thread.
    /// Outside one, the system opens it.
    @Entry var threadLink: @MainActor (URL, Int?) -> OpenURLAction.Result = { url, _ in LinkGate.shared.decide(url) }
    @Entry var litStep: Int?
    /// Opens a thread on top of this one, so Back comes back here.
    @Entry var pushThread: @MainActor (String) -> Void = { _ in }
    /// The open thread, whose reply buttons a tap presses. Nil outside one.
    @Entry var buttonThreadId: String?
}

extension ThreadLinks.Hit: Identifiable {
    public var id: Self { self }
}

/// A picture the agent pinned rather than wrote into its reply.
struct PinnedPicture: View {
    var image: MessageImage

    var body: some View {
        if let url = URL(string: image.url) {
            ReplyPicture(url: url, alt: "", width: image.width, height: image.height)
        }
    }
}

/// A markdown table: a bold header row, lines between rows, and sideways
/// scrolling when it's wider than the phone, as tables are in Safari.
private struct MarkdownTable: View {
    let header: [String]
    let alignments: [MarkdownBlock.Alignment]
    let rows: [[String]]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 6) {
                GridRow { cells(header).fontWeight(.semibold) }
                ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                    Divider().gridCellUnsizedAxes(.horizontal)
                    GridRow { cells(row) }
                }
            }
            .font(.subheadline)
            .padding(10)
        }
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
    }

    private func cells(_ texts: [String]) -> some View {
        ForEach(Array(texts.enumerated()), id: \.offset) { i, text in
            LinkedText(MarkdownText.inline(text))
                // Cells wrap rather than run off forever; past this the row scrolls.
                .frame(maxWidth: 220, alignment: frameAlignment(i))
                .gridColumnAlignment(columnAlignment(i))
        }
    }

    private func alignment(_ i: Int) -> MarkdownBlock.Alignment {
        i < alignments.count ? alignments[i] : .leading
    }

    private func columnAlignment(_ i: Int) -> HorizontalAlignment {
        switch alignment(i) { case .leading: .leading; case .center: .center; case .trailing: .trailing }
    }

    private func frameAlignment(_ i: Int) -> Alignment {
        switch alignment(i) { case .leading: .leading; case .center: .center; case .trailing: .trailing }
    }
}

/// A draft Mike changed on the Mac and sent with a message: "Your edited
/// email", which opens to the draft he sent (the Mac's bubble chip).
struct EditedDraftChip: View {
    let draft: DraftBlock
    @State private var open = false

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            Button {
                open.toggle()
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: draft.kind == .email ? "envelope" : draft.kind == .slack ? "bubble.left" : "doc.text")
                        .foregroundStyle(.secondary)
                    Text(draft.editedLabel).foregroundStyle(.primary)
                    Text(open ? "Hide" : "Show").foregroundStyle(.tint)
                }
                .font(.footnote)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(.quaternary))
            }
            .buttonStyle(.plain)
            .accessibilityHint("Your version of the agent's draft, sent with this message for it to use")
            if open {
                DraftBlockView(draft: draft)
            }
        }
    }
}
