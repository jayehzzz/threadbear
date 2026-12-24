import Foundation
import Observation
import SwiftUI
import ThreadbearKit
import UIKit

/// The app's live state: who it's paired with, the runners and the three
/// thread lists, each a Convex subscription kept open while the app runs.
@MainActor @Observable
final class AppModel {
    private(set) var pairing: Pairing?
    private(set) var backend: (any Backend)?
    private(set) var runners: [PhoneRunner] = []
    /// The projects by runner and id (projectKey), for the rows' icons
    /// (backend API 5 carries them). A project id is only its runner's own:
    /// another runner can use the same one, so a thread's project is looked
    /// up under the thread's own runner (Daybreak finding 141).
    private(set) var projects: [String: PhoneProject] = [:]
    /// The logins and their models (backend API 20), for the new thread pickers.
    private(set) var accounts: [PhoneAccount] = []
    var opensSettingsAtLaunch = false
    /// `-ThreadbearOpenModelPicker`: open the model picker sheet on launch, for screenshots.
    var opensModelPickerAtLaunch = false
    /// `-ThreadbearExpandLogin`: expand the Login footer inside the model picker sheet.
    var expandsLoginAtLaunch = false
    /// `-ThreadbearRunnerOrder`: Settings' runner order screen, for screenshots.
    let opensRunnerOrderAtLaunch = ProcessInfo.processInfo.arguments.contains("-ThreadbearRunnerOrder")
    private(set) var inbox: [PhoneThread] = []
    /// Optimistic thread model/pool/effort/login changes until Convex catches up or the runner refuses.
    private var pendingSettings: [String: [ThreadSettingsChange]] = [:]
    /// Every command sent from this phone and waited on (archive, hibernate,
    /// rename, star, wake, mark read, bring back, Stop, reply buttons, card
    /// answers), by what it's about: the one place a control reads whether
    /// it's on its way, done, refused or timed out (PendingCommand). An
    /// archived row stays out of the lists while its archive `holdsChange`,
    /// which waits for the Mac if it's asleep.
    let commands = PendingCommands()
    /// Rows sliding off the inbox on their way out (`archive`): the animation only.
    private(set) var slidingOff: Set<String> = []
    /// Whether a thread's page is over the inbox (InboxView says).
    @ObservationIgnored var threadOpen = false
    /// Hibernates asked for whose row hasn't started to sink yet (`hibernate`).
    @ObservationIgnored private var startingHibernate: Set<String> = []
    /// Bumped on each unpair and leaving the demo, so a hibernate waiting on
    /// its animation then lets go rather than tucking the old pairing's row.
    @ObservationIgnored private var connectionEpoch = 0
    /// Rows sinking towards the Hibernating heading on their way out (`hibernate`): the animation only.
    private(set) var sinking: Set<String> = []
    /// Hibernated from this phone, kept out of the lists and on the heading's
    /// count until Convex catches up. The command itself is in `commands`;
    /// this is the heading's count, which the lists catch up with separately.
    private(set) var tucks = Tucks()
    /// Recent archive/hibernate toast and optimistically restored inbox rows.
    private(set) var undoShelf = UndoShelf()
    var undoNotice: UndoNotice? { undoShelf.notice }
    @ObservationIgnored private var undoDismissTask: Task<Void, Never>?
    @ObservationIgnored private var pendingArchiveTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var pendingHibernateTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var threadUpdateTail: [String: (id: UUID, task: Task<Void, Never>)] = [:]
    /// He's just taken the last row away, for the empty view to wave.
    private var inboxCleared = InboxCleared()
    var inboxJustCleared: Bool { inboxCleared.isPending(now: .now) }
    private(set) var hibernating: [PhoneThread] = []
    private(set) var den: [PhoneThread] = []
    /// For each thread a schedule will message, the one due soonest: the
    /// inbox's Waiting section.
    private(set) var wakes: [String: PhoneSchedule] = [:]
    /// How many are hibernating and archived (backend API 16), for the
    /// folded headings. Nil on an older backend.
    private(set) var counts: PhoneCounts?
    /// Which headings are folded, remembered across launches.
    private(set) var folds = SectionFolds(saved: UserDefaults.standard.stringArray(forKey: "foldedSections"))
    /// A search is on: it looks in the put-away lists too, so they load.
    private(set) var searching = false
    /// The live thread lists, one subscription per view that's wanted
    /// (`folds.views`). A folded Hibernating or Archived has none.
    private var listTasks: [ThreadsView: Task<Void, Never>] = [:]
    /// The lists that have had their first answer from Convex. Until then
    /// a list is loading, not empty: saying "Nothing in the inbox" at
    /// launch, before anything had arrived, read as if it was (Mike, 30 Oct).
    private(set) var loaded: Set<ThreadsView> = []
    private(set) var connected = true
    /// The token was refused (expired or revoked): the app shows pairing again.
    private(set) var authProblem: String?
    private(set) var lastError: String?
    /// Pending visitor access requests for private hosted HTML pages (API 129).
    private(set) var artifactAccessRequests: [ArtifactAccessRequest] = []
    private(set) var accessRequestsLoaded = false
    /// Request ids currently being answered (`true` = Make public, `false` = Ignore).
    private(set) var resolvingAccessRequests: [String: Bool] = [:]
    private(set) var accessRequestError: String?
    /// Set when the Mac's backend is older than this app needs.
    private(set) var backendProblem: String?
    /// The backend's API version once phone:me has answered (nil before).
    private(set) var apiVersion: Int?
    /// The website's address as phone:me says it, for share links (nil
    /// before it answers, and from a backend that doesn't say).
    private var siteSaid: String?
    /// Whether threads read phone:messages (API 2) rather than phone:thread's
    /// newest 20 plus the runner's paging.
    var hasMessagePages: Bool { (apiVersion ?? 0) >= BackendCompatibility.messagePagesAPIVersion }
    /// Whether to ask for the lines a thread writes when its login runs out
    /// (role `note`): an older backend refuses the argument.
    var hasDesignReviews: Bool { isFake || (apiVersion ?? 0) >= BackendCompatibility.designReviewsAPIVersion }
    /// Whether a review's answer can carry the phone's own marks (API 106).
    var hasReviewMarks: Bool { isFake || (apiVersion ?? 0) >= BackendCompatibility.reviewMarksAPIVersion }
    var hasLoginNotes: Bool { (apiVersion ?? 0) >= BackendCompatibility.loginNotesAPIVersion }

    /// Archived threads past the den's newest 100 with these words in
    /// (API 16), and from API 74 any thread with one in any message. Empty
    /// from an older backend, or when the call fails: the search still
    /// shows what the phone has, so a failure isn't worth a toast.
    func searchOlderArchived(_ text: String) async -> [PhoneThread] {
        guard let backend, (apiVersion ?? 0) >= BackendCompatibility.searchAPIVersion else { return [] }
        let everywhere = (apiVersion ?? 0) >= BackendCompatibility.searchEverywhereAPIVersion
        return (try? await backend.search(text, everywhere: everywhere)) ?? []
    }
    /// When this phone is notified, kept on the phone and sent to the backend
    /// with each registration and change (API 3).
    private(set) var notifyMode: NotifyMode = NotifyMode(rawValue: UserDefaults.standard.string(forKey: "notifyMode") ?? "") ?? .away
    /// The setting shows once the backend takes it and notifications are on.
    var canChooseNotifications: Bool {
        !isFake && apnsToken != nil && (apiVersion ?? 0) >= BackendCompatibility.notificationSettingAPIVersion
    }

    /// Whether to ask for notification permission. Only a backend that says
    /// it can't send any stops it: one that can't be reached right now is
    /// asked about as ever.
    func backendSendsNotifications() async -> Bool {
        guard let backend, let identity = try? await backend.me() else { return true }
        return identity.sendsNotifications
    }

    func setNotifyMode(_ mode: NotifyMode) {
        notifyMode = mode
        UserDefaults.standard.set(mode.rawValue, forKey: "notifyMode")
        guard let backend, let apnsToken, !isFake else { return }
        Task {
            do { try await backend.setNotifications(apnsToken: apnsToken, notify: mode) } catch {
                self.lastError = "Couldn't change notifications: \(error.localizedDescription)"
            }
        }
    }
    /// The thread open on screen with the app in front, or left (`open`
    /// false): no push for it comes to this phone meanwhile (phone:setViewing).
    /// Each waits for the one before, so a clear can't overtake the open
    /// after it. Quiet on failure: at worst a push comes.
    func viewing(_ threadId: String, open: Bool) {
        guard let backend, let apnsToken, !isFake else { return }
        let before = viewingSend
        viewingSend = Task {
            await before?.value
            try? await backend.setViewing(apnsToken: apnsToken, threadId: threadId, open: open)
        }
    }
    @ObservationIgnored private var viewingSend: Task<Void, Never>?

    /// Ticks every 15 s so "5m" and "Mac offline" stay right.
    private(set) var now = Date.now
    /// A thread a notification tap asked for, for the inbox to open.
    var openThreadId: String?
    /// `-ThreadbearCompose <text>` (Debug only): open New thread with this
    /// typed in, for the screenshots.
    var composeText: String?
    /// `-ThreadbearDraft <text>` (Debug only): start the open thread's reply
    /// box with this typed in ("/co" shows the slash command palette).
    var draftText: String?
    /// `-ThreadbearClip <text>` (Debug only): plays starting a thread, for
    /// filming, as nothing can tap the simulator. New thread opens, the words
    /// type in, then Start; each step prints "CLIP <step> <time>" so taps can
    /// be drawn where they happened. NewThreadView follows these two.
    var clipTyped: String?
    var clipStartTaps = 0
    /// `-ThreadbearSearch <text>` (Debug only): start with this in the
    /// inbox's search, for the screenshots.
    var searchText: String?
    /// `-ThreadbearScrollTo <threadId>` (Debug only): start with the inbox
    /// scrolled to this row, for seeing the headings stick.
    var scrollToThreadId: String?
    /// `-ThreadbearPhoto <path>` (Debug only): start the composers with this
    /// photo, for the screenshots, as nothing can tap the system picker.
    /// With `-ThreadbearSlowPhoto` it takes a few seconds, to see the spinner tile.
    var loadSamplePhoto: (@Sendable () async -> Data?)?

    /// Whether this backend takes photos. The demo does, so App Review sees it.
    var canStar: Bool { isFake || (apiVersion ?? 0) >= BackendCompatibility.starsAPIVersion }
    /// Whether a thread can be shared by link from here (backend API 8, phone:share).
    var canShare: Bool { isFake || (apiVersion ?? 0) >= BackendCompatibility.shareAPIVersion }
    /// Where a shared thread's link goes: the website (ThreadSharing.site).
    var shareSite: URL? { ThreadSharing.site(said: siteSaid, deploymentURL: pairing?.deploymentURL) }
    var canSendPhotos: Bool { isFake || (apiVersion ?? 0) >= BackendCompatibility.photosAPIVersion }
    var canSendVideos: Bool { isFake || (apiVersion ?? 0) >= BackendCompatibility.videosAPIVersion }
    /// Whether a secret card can be answered here (backend API 35, phone:secret).
    var canAnswerSecrets: Bool { isFake || (apiVersion ?? 0) >= BackendCompatibility.secretsAPIVersion }
    /// Whether messages waiting for their runner can be listed and cancelled
    /// (backend API 57, phone:waiting and phone:cancel).
    var canSeeWaiting: Bool { isFake || (apiVersion ?? 0) >= BackendCompatibility.waitingSendsAPIVersion }
    /// Whether the reply box's slash command palette can ask the runner
    /// for a thread's list (backend API 62, phone:slashCommands).
    var canUseSlashCommands: Bool { isFake || (apiVersion ?? 0) >= BackendCompatibility.slashCommandsAPIVersion }
    var canAskPRs: Bool { isFake || (apiVersion ?? 0) >= BackendCompatibility.prStatesAPIVersion }
    var canStop: Bool { isFake || (apiVersion ?? 0) >= BackendCompatibility.stopAPIVersion }
    /// An archive note's Should've shown me: the backend takes the verdict on unarchive (API 156).
    var canSayShouldHaveShown: Bool { isFake || (apiVersion ?? 0) >= BackendCompatibility.shouldHaveShownAPIVersion }
    /// Whether an existing thread's model, effort, pool or login can be changed
    /// from the phone (backend API 106).
    var canChangeThreadSettings: Bool { isFake || (apiVersion ?? 0) >= BackendCompatibility.mobilePickerAPIVersion }

    func runner(for runnerId: String?) -> PhoneRunner? {
        if let runnerId, let found = runners.first(where: { $0.runnerId == runnerId }) { return found }
        return NewThreadChoices.runner(runners, now: now) ?? runners.first
    }

    func modelPickerContext(for thread: PhoneThread) -> ModelPickerContext {
        ModelPickerContext.forThread(thread, runner: runner(for: thread.runnerId), accounts: accounts)
    }

    func newThreadPickerContext(settings: NewThreadSettings, runnerId: String?) -> ModelPickerContext {
        ModelPickerContext.forNewThread(
            settings: settings,
            runner: runner(for: runnerId),
            accounts: accounts,
            remembered: lastPickerPrefs,
            now: now
        )
    }

    func isChangingSettings(_ threadId: String) -> Bool {
        commands[.settings(threadId)].locked
    }

    /// Changes a thread's model, effort, pool or login optimistically (`shown`),
    /// rolling back with an error if the runner refuses it.
    func updateSettings(threadId: String, change: ThreadSettingsChange) {
        guard backend != nil, canChangeThreadSettings else { return }
        let key = CommandKey.settings(threadId)
        if commands[key].holdsChange {
            pendingSettings[threadId, default: []].append(change)
            commands.forget(key)
        } else {
            pendingSettings[threadId] = [change]
        }
        let started = commands.start(key, send: { try await $0.update(threadId: threadId, change: .settings(change)) }) { [weak self] state in
            if !state.holdsChange {
                self?.pendingSettings.removeValue(forKey: threadId)
            }
            self?.said(state, failing: "The runner couldn't change that thread's model.")
        }
        if !started {
            pendingSettings.removeValue(forKey: threadId)
        }
    }
    /// Each thread's slash commands once its runner has answered (SlashPaletteList).
    var slashCommands: [String: [SlashCommand]] = [:]
    /// Why a thread's list didn't come: its runner is away, or it failed.
    var slashCommandsProblem: [String: String] = [:]
    @ObservationIgnored private var slashLoading: Set<String> = []
    @ObservationIgnored private var prFactsByThread: [String: PRFacts] = [:]
    /// The commands picked from the palette lately, newest first (synced via `userPrefs.recentSlash`).
    var recentSlashCommands: [String] = UserDefaults.standard.stringArray(forKey: "recentSlashCommands") ?? []
    /// Last-used new-thread picker choices (synced via `userPrefs.lastPicker`).
    var lastPickerPrefs: LastPickerPrefs = AppModel.loadLocalLastPicker()
    /// App-wide accent colour (synced via `userPrefs.accent`).
    var accentChoice: AccentChoice = AccentChoice.fromName(UserDefaults.standard.string(forKey: "accentChoice"))
    var accentColor: Color? { accentChoice.swiftUIColor }
    /// The Mac's saved task views (`userPrefs.taskViews`, API 158), the Tasks
    /// page's chips; nil until the Mac has synced any. Kept for the next launch.
    var taskViews: [SavedTaskView]? = AppModel.loadLocalTaskViews()

    @ObservationIgnored private var userPrefsSaveTask: Task<Void, Never>?
    @ObservationIgnored private var userPrefsSeedRetryTask: Task<Void, Never>?
    @ObservationIgnored private var userPrefsSaveToken: UInt64 = 0
    @ObservationIgnored private var inFlightUserPrefsPatch: UserPrefsPatch?
    @ObservationIgnored private var inFlightUserPrefsOnlyIfUnset = false
    @ObservationIgnored private var queuedUserPrefsSave: (patch: UserPrefsPatch, onlyIfUnset: Bool)?
    @ObservationIgnored private var rollbackUserPrefsBaseline = UserPrefsPatch()
    @ObservationIgnored private var lastServerUserPrefs = UserPrefsSnapshot()
    @ObservationIgnored private var userPrefsSeededConnection: Int?
    @ObservationIgnored private var pendingReconnectUserPrefs: (patch: UserPrefsPatch, baseline: UserPrefsPatch)?

    private static func loadLocalLastPicker() -> LastPickerPrefs {
        guard let data = UserDefaults.standard.data(forKey: "lastPickerPrefs"),
              let decoded = try? JSONDecoder().decode(LastPickerPrefs.self, from: data) else {
            return LastPickerPrefs()
        }
        return decoded
    }

    private static func loadLocalTaskViews() -> [SavedTaskView]? {
        guard let data = UserDefaults.standard.data(forKey: "taskViews") else { return nil }
        return (try? JSONDecoder().decode(JSONValue.self, from: data)).map(SavedTaskView.listViews)
    }

    private func setLocalTaskViews(_ views: [SavedTaskView]) {
        if taskViews != views { taskViews = views }
        if !isFake, let data = try? JSONEncoder().encode(views) {
            UserDefaults.standard.set(data, forKey: "taskViews")
        }
    }

    private func capturePendingUserPrefs() -> (patch: UserPrefsPatch, baseline: UserPrefsPatch)? {
        var combined = UserPrefsPatch()
        if let inFlight = inFlightUserPrefsPatch, !inFlightUserPrefsOnlyIfUnset {
            combined.merge(inFlight)
        }
        if let queued = queuedUserPrefsSave, !queued.onlyIfUnset {
            combined.merge(queued.patch)
        }
        guard !combined.isEmpty else { return nil }
        return (combined, rollbackUserPrefsBaseline)
    }

    private func resetUserPrefsSync(preservePending: Bool = false) {
        let pending = preservePending ? capturePendingUserPrefs() : nil
        userPrefsSaveToken &+= 1
        userPrefsSaveTask?.cancel()
        userPrefsSaveTask = nil
        userPrefsSeedRetryTask?.cancel()
        userPrefsSeedRetryTask = nil
        inFlightUserPrefsPatch = nil
        inFlightUserPrefsOnlyIfUnset = false
        queuedUserPrefsSave = nil
        rollbackUserPrefsBaseline = UserPrefsPatch()
        lastServerUserPrefs = UserPrefsSnapshot()
        userPrefsSeededConnection = nil
        pendingReconnectUserPrefs = pending
    }

    private func clearLocalSyncedPrefs() {
        UserDefaults.standard.removeObject(forKey: "starredModels")
        starredModels = []
        UserDefaults.standard.removeObject(forKey: "recentSlashCommands")
        UserDefaults.standard.removeObject(forKey: "lastPickerPrefs")
        UserDefaults.standard.removeObject(forKey: "accentChoice")
        UserDefaults.standard.removeObject(forKey: "taskViews")
        taskViews = nil
        DictationWords.shared.resetForUnpair()
        recentSlashCommands = []
        lastPickerPrefs = LastPickerPrefs()
        accentChoice = .system
    }

    private func setLocalRecentSlash(_ list: [String]) {
        if recentSlashCommands != list { recentSlashCommands = list }
        if !isFake { UserDefaults.standard.set(list, forKey: "recentSlashCommands") }
    }

    private func setLocalLastPicker(_ lp: LastPickerPrefs) {
        if lastPickerPrefs != lp { lastPickerPrefs = lp }
        if !isFake, let data = try? JSONEncoder().encode(lp) {
            UserDefaults.standard.set(data, forKey: "lastPickerPrefs")
        }
    }

    private func setLocalAccent(_ choice: AccentChoice) {
        if accentChoice != choice { accentChoice = choice }
        if !isFake { UserDefaults.standard.set(choice.rawValue, forKey: "accentChoice") }
    }

    private func userPrefFieldPending(_ field: String) -> Bool {
        (inFlightUserPrefsPatch?.hasField(field) == true)
            || (queuedUserPrefsSave?.patch.hasField(field) == true)
    }

    private func mergeServerUserPrefs(_ incoming: UserPrefsSnapshot, applyUnpending: Bool) {
        if let list = incoming.recentSlash, incoming.rev(for: "recentSlash") >= lastServerUserPrefs.rev(for: "recentSlash") {
            lastServerUserPrefs.revs["recentSlash"] = incoming.rev(for: "recentSlash")
            lastServerUserPrefs.recentSlash = list
            if applyUnpending && !userPrefFieldPending("recentSlash") { setLocalRecentSlash(list) }
        }
        if let lp = incoming.lastPicker, incoming.rev(for: "lastPicker") >= lastServerUserPrefs.rev(for: "lastPicker") {
            lastServerUserPrefs.revs["lastPicker"] = incoming.rev(for: "lastPicker")
            lastServerUserPrefs.lastPicker = lp
            if applyUnpending && !userPrefFieldPending("lastPicker") { setLocalLastPicker(lp) }
        }
        if let name = incoming.accent, incoming.rev(for: "accent") >= lastServerUserPrefs.rev(for: "accent") {
            lastServerUserPrefs.revs["accent"] = incoming.rev(for: "accent")
            lastServerUserPrefs.accent = name
            if applyUnpending && !userPrefFieldPending("accent") { setLocalAccent(AccentChoice.fromName(name)) }
        }
        if let words = incoming.dictationWords, incoming.rev(for: "dictationWords") >= lastServerUserPrefs.rev(for: "dictationWords") {
            lastServerUserPrefs.revs["dictationWords"] = incoming.rev(for: "dictationWords")
            lastServerUserPrefs.dictationWords = words
            if applyUnpending && !userPrefFieldPending("dictationWords") && !isFake {
                DictationWords.shared.applySynced(words)
            }
        }
        // Only the Mac writes these, so nothing here is ever pending.
        if let views = incoming.taskViews, incoming.rev(for: "taskViews") >= lastServerUserPrefs.rev(for: "taskViews") {
            lastServerUserPrefs.revs["taskViews"] = incoming.rev(for: "taskViews")
            setLocalTaskViews(views)
        }
    }

    private func buildLocalUserPrefsSeed() -> UserPrefsPatch {
        var seed = UserPrefsPatch()
        if lastServerUserPrefs.rev(for: "recentSlash") == 0, !recentSlashCommands.isEmpty {
            seed.recentSlash = recentSlashCommands
        }
        if lastServerUserPrefs.rev(for: "lastPicker") == 0, !lastPickerPrefs.isEmpty {
            var seeded = lastPickerPrefs
            if let pid = seeded.poolId,
               runners.contains(where: { ($0.usagePools ?? []).contains { $0.id == pid && $0.isFolderKept } }) {
                seeded.poolId = nil
            }
            if !seeded.isEmpty {
                seed.lastPicker = seeded
            }
        }
        if lastServerUserPrefs.rev(for: "accent") == 0, accentChoice != .system {
            seed.accent = accentChoice.rawValue
        }
        if lastServerUserPrefs.rev(for: "dictationWords") == 0, DictationWords.shared.hasCustomSavedWords {
            seed.dictationWords = DictationWords.shared.words
        }
        return seed
    }

    private func receiveUserPrefs(_ remote: UserPrefsSnapshot?) {
        if let snap = remote {
            mergeServerUserPrefs(snap, applyUnpending: true)
        }
        guard !isFake, userPrefsSeededConnection != connection,
              userPrefsSaveTask == nil, queuedUserPrefsSave == nil else { return }
        let seed = buildLocalUserPrefsSeed()
        if !seed.isEmpty {
            userPrefsSeededConnection = connection
            enqueueUserPrefsSave(seed, onlyIfUnset: true, baseline: seed)
        }
    }

    private func scheduleUserPrefsSeedRetry() {
        guard !isFake else { return }
        let seed = buildLocalUserPrefsSeed()
        guard !seed.isEmpty else { return }
        userPrefsSeedRetryTask?.cancel()
        let token = userPrefsSaveToken
        let conn = connection
        userPrefsSeedRetryTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(15))
            guard !Task.isCancelled, let self,
                  self.userPrefsSaveToken == token, self.connection == conn,
                  self.userPrefsSaveTask == nil, self.queuedUserPrefsSave == nil else { return }
            self.userPrefsSeedRetryTask = nil
            let latestSeed = self.buildLocalUserPrefsSeed()
            guard !latestSeed.isEmpty else { return }
            self.userPrefsSeededConnection = conn
            self.enqueueUserPrefsSave(latestSeed, onlyIfUnset: true, baseline: latestSeed)
        }
    }

    private func reconcileUserPrefsFields(_ fields: UserPrefsPatch, fallback: UserPrefsPatch?) {
        if fields.recentSlash != nil, let list = lastServerUserPrefs.recentSlash ?? fallback?.recentSlash {
            setLocalRecentSlash(list)
        }
        if fields.lastPicker != nil, let lp = lastServerUserPrefs.lastPicker ?? fallback?.lastPicker {
            setLocalLastPicker(lp)
        }
        if fields.accent != nil, let name = lastServerUserPrefs.accent ?? fallback?.accent {
            setLocalAccent(AccentChoice.fromName(name))
        }
        if fields.dictationWords != nil, let words = lastServerUserPrefs.dictationWords ?? fallback?.dictationWords, !isFake {
            DictationWords.shared.applySynced(words)
        }
    }

    private func enqueueUserPrefsSave(_ patch: UserPrefsPatch, onlyIfUnset: Bool, baseline: UserPrefsPatch) {
        guard let backend, !patch.isEmpty else { return }
        userPrefsSeedRetryTask?.cancel()
        userPrefsSeedRetryTask = nil
        if userPrefsSaveTask != nil {
            rollbackUserPrefsBaseline.fillMissing(from: baseline)
            if var existing = queuedUserPrefsSave {
                if onlyIfUnset && !existing.onlyIfUnset { return }
                if !onlyIfUnset && existing.onlyIfUnset {
                    queuedUserPrefsSave = (patch, false)
                } else {
                    existing.patch.merge(patch)
                    queuedUserPrefsSave = existing
                }
            } else {
                queuedUserPrefsSave = (patch, onlyIfUnset)
            }
            return
        }
        userPrefsSaveToken &+= 1
        let token = userPrefsSaveToken
        inFlightUserPrefsPatch = patch
        inFlightUserPrefsOnlyIfUnset = onlyIfUnset
        rollbackUserPrefsBaseline = baseline
        userPrefsSaveTask = Task { [weak self] in
            do {
                let saved = try await backend.setUserPrefs(patch, onlyIfUnset: onlyIfUnset)
                guard let self, self.userPrefsSaveToken == token else { return }
                self.userPrefsSaveTask = nil
                self.inFlightUserPrefsPatch = nil
                self.inFlightUserPrefsOnlyIfUnset = false
                self.mergeServerUserPrefs(saved, applyUnpending: false)
                if let next = self.queuedUserPrefsSave {
                    let unqueued = patch.withoutFields(in: next.patch)
                    if !unqueued.isEmpty {
                        self.reconcileUserPrefsFields(unqueued, fallback: nil)
                    }
                    let keepBaseline = self.rollbackUserPrefsBaseline
                    self.queuedUserPrefsSave = nil
                    self.enqueueUserPrefsSave(next.patch, onlyIfUnset: next.onlyIfUnset, baseline: keepBaseline)
                } else {
                    self.rollbackUserPrefsBaseline = UserPrefsPatch()
                    self.reconcileUserPrefsFields(patch, fallback: nil)
                    if self.userPrefsSeededConnection == nil, !self.buildLocalUserPrefsSeed().isEmpty {
                        self.scheduleUserPrefsSeedRetry()
                    }
                }
            } catch is CancellationError {
                guard let self, self.userPrefsSaveToken == token else { return }
                self.userPrefsSaveTask = nil
                self.inFlightUserPrefsPatch = nil
                self.inFlightUserPrefsOnlyIfUnset = false
            } catch {
                guard let self, self.userPrefsSaveToken == token else { return }
                self.userPrefsSaveTask = nil
                self.inFlightUserPrefsPatch = nil
                self.inFlightUserPrefsOnlyIfUnset = false
                let keepBaseline = self.rollbackUserPrefsBaseline
                if let next = self.queuedUserPrefsSave {
                    let unqueued = patch.withoutFields(in: next.patch)
                    if !unqueued.isEmpty {
                        if onlyIfUnset {
                            self.reconcileUserPrefsFields(unqueued, fallback: nil)
                            if !self.buildLocalUserPrefsSeed().isEmpty {
                                self.userPrefsSeededConnection = nil
                            }
                        } else {
                            self.reconcileUserPrefsFields(unqueued, fallback: keepBaseline)
                            self.lastError = "Couldn't save preferences: \(error.localizedDescription)"
                        }
                    }
                    self.queuedUserPrefsSave = nil
                    self.enqueueUserPrefsSave(next.patch, onlyIfUnset: next.onlyIfUnset, baseline: keepBaseline)
                } else if onlyIfUnset {
                    self.rollbackUserPrefsBaseline = UserPrefsPatch()
                    self.reconcileUserPrefsFields(patch, fallback: nil)
                    if !self.buildLocalUserPrefsSeed().isEmpty {
                        self.userPrefsSeededConnection = nil
                        self.scheduleUserPrefsSeedRetry()
                    }
                } else {
                    self.rollbackUserPrefsBaseline = UserPrefsPatch()
                    self.reconcileUserPrefsFields(patch, fallback: keepBaseline)
                    self.lastError = "Couldn't save preferences: \(error.localizedDescription)"
                }
            }
        }
    }

    private func canSyncUserPrefs() -> Bool {
        backend != nil && (isFake || (apiVersion ?? 0) >= BackendCompatibility.userPrefsAPIVersion)
    }

    func recordSlashCommand(_ name: String) {
        let before = recentSlashCommands
        let next = SlashPalette.used(name, recent: before)
        setLocalRecentSlash(next)
        if next != before, canSyncUserPrefs() {
            enqueueUserPrefsSave(UserPrefsPatch(recentSlash: next), onlyIfUnset: false, baseline: UserPrefsPatch(recentSlash: before))
        }
    }

    func rememberNewThreadPicker(poolId: String?, folderKept: Bool = false, provider: String?, modelId: String?, effort: String?) {
        let before = lastPickerPrefs
        var next = before
        if let poolId, !poolId.isEmpty {
            if folderKept {
                if next.poolId == poolId { next.poolId = nil }
            } else {
                next.poolId = poolId
            }
            if let provider, !provider.isEmpty {
                var pp = next.poolProviders ?? [:]
                pp[poolId] = provider
                next.poolProviders = pp
            }
        }
        if let provider, !provider.isEmpty {
            if let modelId, !modelId.isEmpty {
                var ms = next.models ?? [:]
                ms[provider] = modelId
                next.models = ms
            }
            if let effort, !effort.isEmpty {
                var es = next.efforts ?? [:]
                es[provider] = effort
                next.efforts = es
            }
        }
        guard next != before else { return }
        setLocalLastPicker(next)
        if canSyncUserPrefs() {
            enqueueUserPrefsSave(UserPrefsPatch(lastPicker: next), onlyIfUnset: false, baseline: UserPrefsPatch(lastPicker: before))
        }
    }

    func setAccentChoice(_ choice: AccentChoice) {
        let before = accentChoice
        guard choice != before else { return }
        setLocalAccent(choice)
        if canSyncUserPrefs() {
            enqueueUserPrefsSave(UserPrefsPatch(accent: choice.rawValue), onlyIfUnset: false, baseline: UserPrefsPatch(accent: before.rawValue))
        }
    }

    func saveDictationWords(before: [String], after: [String]) {
        guard !isFake, canSyncUserPrefs() else { return }
        enqueueUserPrefsSave(UserPrefsPatch(dictationWords: after), onlyIfUnset: false, baseline: UserPrefsPatch(dictationWords: before))
    }
    /// Models starred in the model picker, as `"<provider>:<id>"` keys, in the order starred.
    var starredModels: [String] = UserDefaults.standard.stringArray(forKey: "starredModels") ?? []
    @ObservationIgnored private var starredSaveTask: Task<Void, Never>?
    @ObservationIgnored private var starredSeedRetryTask: Task<Void, Never>?
    @ObservationIgnored private var starredSaveToken: UInt64 = 0
    @ObservationIgnored private var queuedStarredSave: (models: [String], onlyIfUnset: Bool)?
    @ObservationIgnored private var lastServerStarred: [String]?
    @ObservationIgnored private var lastServerStarredRev: Int = 0
    @ObservationIgnored private var starredSeededConnection: Int?

    private func resetStarredSync() {
        starredSaveToken &+= 1
        starredSaveTask?.cancel()
        starredSaveTask = nil
        starredSeedRetryTask?.cancel()
        starredSeedRetryTask = nil
        queuedStarredSave = nil
        lastServerStarred = nil
        lastServerStarredRev = 0
        starredSeededConnection = nil
    }

    private func setLocalStarredModels(_ models: [String]) {
        if starredModels != models { starredModels = models }
        if !isFake { UserDefaults.standard.set(models, forKey: "starredModels") }
    }

    private func receiveStarredModels(_ remote: StarredModelsSnapshot?) {
        if let snap = remote {
            guard snap.rev >= lastServerStarredRev else { return }
            lastServerStarredRev = snap.rev
            lastServerStarred = snap.models
            starredSeedRetryTask?.cancel()
            starredSeedRetryTask = nil
            if starredSaveTask == nil && queuedStarredSave == nil {
                setLocalStarredModels(snap.models)
            }
        } else if lastServerStarredRev == 0, !isFake, !starredModels.isEmpty,
                  starredSeededConnection != connection,
                  starredSaveTask == nil, queuedStarredSave == nil {
            starredSeededConnection = connection
            enqueueStarredSave(starredModels, onlyIfUnset: true, rollbackTo: starredModels)
        }
    }

    private func scheduleStarredSeedRetry() {
        guard !isFake, lastServerStarred == nil, !starredModels.isEmpty else { return }
        starredSeedRetryTask?.cancel()
        let token = starredSaveToken
        let conn = connection
        starredSeedRetryTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(15))
            guard !Task.isCancelled, let self,
                  self.starredSaveToken == token, self.connection == conn,
                  self.lastServerStarred == nil, !self.starredModels.isEmpty,
                  self.starredSaveTask == nil, self.queuedStarredSave == nil else { return }
            self.starredSeedRetryTask = nil
            self.starredSeededConnection = conn
            self.enqueueStarredSave(self.starredModels, onlyIfUnset: true, rollbackTo: self.starredModels)
        }
    }

    private func enqueueStarredSave(_ models: [String], onlyIfUnset: Bool, rollbackTo: [String]) {
        guard let backend else { return }
        starredSeedRetryTask?.cancel()
        starredSeedRetryTask = nil
        if starredSaveTask != nil {
            if !(onlyIfUnset && queuedStarredSave?.onlyIfUnset == false) {
                queuedStarredSave = (models, onlyIfUnset)
            }
            return
        }
        starredSaveToken &+= 1
        let token = starredSaveToken
        starredSaveTask = Task { [weak self] in
            do {
                let saved = try await backend.setStarredModels(models, onlyIfUnset: onlyIfUnset)
                guard let self, self.starredSaveToken == token else { return }
                self.starredSaveTask = nil
                let resolved: [String]
                if saved.rev >= self.lastServerStarredRev {
                    self.lastServerStarredRev = saved.rev
                    self.lastServerStarred = saved.models
                    resolved = saved.models
                } else {
                    resolved = self.lastServerStarred ?? saved.models
                }
                if let next = self.queuedStarredSave {
                    self.queuedStarredSave = nil
                    self.enqueueStarredSave(next.models, onlyIfUnset: next.onlyIfUnset, rollbackTo: resolved)
                } else {
                    self.setLocalStarredModels(resolved)
                }
            } catch is CancellationError {
                guard let self, self.starredSaveToken == token else { return }
                self.starredSaveTask = nil
            } catch {
                guard let self, self.starredSaveToken == token else { return }
                self.starredSaveTask = nil
                if let next = self.queuedStarredSave {
                    self.queuedStarredSave = nil
                    self.enqueueStarredSave(next.models, onlyIfUnset: next.onlyIfUnset, rollbackTo: self.lastServerStarred ?? rollbackTo)
                } else if onlyIfUnset {
                    if let server = self.lastServerStarred {
                        self.setLocalStarredModels(server)
                    } else {
                        self.starredSeededConnection = nil
                        self.scheduleStarredSeedRetry()
                    }
                } else {
                    self.setLocalStarredModels(self.lastServerStarred ?? rollbackTo)
                    self.lastError = "Couldn't save starred models: \(error.localizedDescription)"
                }
            }
        }
    }

    func toggleStarredModel(provider: String, id: String) {
        let before = starredModels
        let next = ModelPicker.toggleStarred(before, provider: provider, id: id)
        setLocalStarredModels(next)
        if backend != nil, isFake || (apiVersion ?? 0) >= BackendCompatibility.starredModelsAPIVersion {
            enqueueStarredSave(next, onlyIfUnset: false, rollbackTo: lastServerStarred ?? before)
        }
    }

    /// Asks the thread's runner for its commands when the palette opens,
    /// once at a time. Kept for the session: a folder's skills change
    /// rarely, and the runner keeps its own copy fresh. A runner that's
    /// away leaves the command waiting; after a while the palette says so.
    func loadSlashCommands(_ threadId: String) {
        guard canUseSlashCommands, let backend, slashCommands[threadId] == nil, !slashLoading.contains(threadId) else { return }
        slashLoading.insert(threadId)
        slashCommandsProblem[threadId] = nil
        Task { [weak self] in
            defer { self?.slashLoading.remove(threadId) }
            do {
                let commandId = try await backend.slashCommands(threadId: threadId)
                let list: [SlashCommand]? = try await withThrowingTaskGroup(of: [SlashCommand]?.self) { group in
                    group.addTask {
                        for try await status in backend.command(commandId) {
                            if status?.state == .done { return status?.commands ?? [] }
                            if status?.state == .failed { throw TransportError.server(status?.note ?? "The runner couldn't list them.") }
                        }
                        return nil
                    }
                    group.addTask {
                        try await Task.sleep(for: .seconds(20))
                        return nil
                    }
                    let first = try await group.next() ?? nil
                    group.cancelAll()
                    return first
                }
                if let list { self?.slashCommands[threadId] = list }
                else { self?.slashCommandsProblem[threadId] = "Its Mac hasn't answered yet. You can still type a command and send it." }
            } catch {
                self?.slashCommandsProblem[threadId] = "Couldn't get its commands: \(error.localizedDescription)"
            }
        }
    }

    /// What's known of the PRs a thread links to, for their pills. Kept for
    /// the session, so one opened again has them from the start.
    func prFacts(_ threadId: String) -> PRFacts {
        if let known = prFactsByThread[threadId] { return known }
        let facts = PRFacts { [weak self] urls in await self?.askPRs(threadId, urls) ?? [] }
        prFactsByThread[threadId] = facts
        return facts
    }

    /// Asks the thread's runner about them. Anything that stops it answering
    /// leaves the pills with what their links say, so there's nothing to tell.
    private func askPRs(_ threadId: String, _ urls: [String]) async -> [PRFact] {
        guard canAskPRs, let backend else { return [] }
        return await withTaskGroup(of: [PRFact].self) { group in
            group.addTask {
                guard let id = try? await backend.prStates(threadId: threadId, urls: urls) else { return [] }
                do {
                    for try await status in backend.command(id) {
                        if status?.state == .done { return status?.prs ?? [] }
                        if status?.state == .failed { return [] }
                    }
                } catch {}
                return []
            }
            group.addTask {
                try? await Task.sleep(for: .seconds(20))
                return []
            }
            let first = await group.next() ?? []
            group.cancelAll()
            return first
        }
    }

    /// The thread's own runner by name while it's offline. Not offlineText,
    /// which only speaks up once every runner is: with Bruce and the cloud
    /// box always up, a message to the sleeping M5 just said "Sending…".
    func offlineRunner(of thread: PhoneThread) -> String? {
        WaitingSends.offlineRunner(thread.runnerId, in: runners, at: now)
    }
    /// The demo's kept runner keys, in memory so it never writes the keychain,
    /// with the sample Mac's as if it came in a pairing link.
    private let demoRunnerKeys = MemoryRunnerKeyStore(FakeBackend.sampleRunnerKeys)
    /// Where the runner keys a secret may be sealed to are kept
    /// (docs/protocol/threads.md, "Trusting the key"), per paired deployment.
    var runnerKeys: any RunnerKeyStore {
        guard !isFake, let pairing else { return demoRunnerKeys }
        return Self.runnerKeys(for: pairing)
    }
    private static func runnerKeys(for pairing: Pairing) -> KeychainRunnerKeyStore {
        KeychainRunnerKeyStore(scope: Pairing.serverName(pairing.deploymentURL))
    }
    /// Threads whose runner is already pinned this session, so a list
    /// arriving doesn't go to the keychain for every row each time.
    private var pinnedThreads = Set<String>()

    /// Pins each listed thread's runner the first time it's seen
    /// (RunnerKeyPins.noteThreads), so a secret card on a thread the
    /// backend later moves to another runner id is refused.
    private func pinRunners(_ list: [PhoneThread]) {
        let fresh = list.filter { !pinnedThreads.contains($0.threadId) }
        guard !fresh.isEmpty else { return }
        RunnerKeyPins.noteThreads(fresh.map { ($0.threadId, $0.runnerId) }, in: runnerKeys)
        pinnedThreads.formUnion(fresh.map(\.threadId))
    }

    /// The models a new thread can start on; empty hides the pickers, as an
    /// older backend would turn an effort down.
    /// The models a new thread on this runner can start on (nil: any runner's).
    func newThreadModels(on runnerId: String?) -> [PhoneModelChoice] {
        isFake || (apiVersion ?? 0) >= BackendCompatibility.modelsAPIVersion ? NewThreadChoices.models(accounts, runnerId: runnerId) : []
    }

    /// Whether there's a runner to choose (backend API 56, which lists them
    /// in Mike's order and keeps one he sets).
    var canChooseRunner: Bool {
        runners.count > 1 && (isFake || (apiVersion ?? 0) >= BackendCompatibility.runnerOrderAPIVersion)
    }

    /// The order last dragged to, until the backend's list comes back in it:
    /// a heartbeat's update in between would otherwise snap the list back,
    /// and the next drag would move the wrong row.
    private var pendingRunnerOrder: [String]?

    /// Puts the runners in this order, here at once and then on the backend,
    /// whose list then comes back the same.
    func setRunnerOrder(_ order: [PhoneRunner]) {
        let ids = order.map(\.runnerId)
        pendingRunnerOrder = ids
        runners = order.map { var r = $0; r.placed = true; return r }
        guard let backend else { return }
        Task {
            do { try await backend.setRunnerOrder(ids) } catch {
                if self.pendingRunnerOrder == ids { self.pendingRunnerOrder = nil }
                self.lastError = "Couldn't save the runner order: \(error.localizedDescription)"
            }
        }
    }

    /// The backend's runners, kept in a dragged order it hasn't caught up with.
    private func receiveRunners(_ list: [PhoneRunner]) {
        guard let pending = pendingRunnerOrder else { runners = list; return }
        // Caught up once its own runners come back in that order; one that's
        // first heartbeated meanwhile is only added at the end.
        if list.map(\.runnerId).filter(pending.contains) == pending.filter(list.map(\.runnerId).contains) {
            pendingRunnerOrder = nil
            runners = list
            return
        }
        let rank = { (r: PhoneRunner) in pending.firstIndex(of: r.runnerId) ?? pending.count }
        runners = list.enumerated().sorted { (rank($0.element), $0.offset) < (rank($1.element), $1.offset) }.map {
            var r = $0.element
            if pending.contains(r.runnerId) { r.placed = true }
            return r
        }
    }

    /// Bumped each time a pairing changes (pair, unpair, startDemo, leaveDemo)
    /// so in-flight uploads, sends and discards never cross onto another server.
    var currentPairingEpoch: Int { connectionEpoch }

    /// Returns the active backend only if the app is still on the same pairing.
    func liveBackend(forPairing epoch: Int) -> (any Backend)? {
        guard connectionEpoch == epoch, authProblem == nil else { return nil }
        return backend
    }

    @ObservationIgnored private var connectionWaiters: [UUID: () -> Void] = [:]

    private func notifyConnectionWaiters() {
        let waiters = Array(connectionWaiters.values)
        connectionWaiters.removeAll()
        for wake in waiters { wake() }
    }

    /// Starts a photo or video on its way to file storage, if it isn't already.
    /// Done as soon as it's picked, so that Send usually has nothing to wait for.
    /// An in-flight upload started on a superseded connection (or another pairing)
    /// goes again, as its mutation may never answer on the old client.
    func startUpload(_ photo: PickedPhoto, forPairing expectedEpoch: Int? = nil) {
        let epoch = expectedEpoch ?? connectionEpoch
        guard liveBackend(forPairing: epoch) != nil else { return }
        switch photo.payload {
        case .photo(let jpeg):
            if let existing = photo.upload,
               photo.uploadPairingEpoch == epoch,
               photo.uploadConnection == connection || existing.isCompleted {
                return
            }
            photo.uploadConnection = connection
            photo.uploadPairingEpoch = epoch
            photo.upload = PhotoUpload(
                upload: { [weak self] in
                    guard let live = await self?.liveBackend(forPairing: epoch) else {
                        throw TransportError.server("Not connected.")
                    }
                    return try await live.uploadPhoto(jpeg)
                },
                discard: { [weak self] id in
                    if let live = await self?.liveBackend(forPairing: epoch) { try? await live.discardPhoto(id) }
                })
        case .video(let fileURL, _, _, let byteCount):
            if let existing = photo.videoUpload,
               photo.uploadPairingEpoch == epoch,
               photo.uploadConnection == connection || existing.isCompleted {
                return
            }
            guard let ranges = VideoPrep.chunkRanges(byteCount: byteCount) else { return }
            photo.uploadConnection = connection
            photo.uploadPairingEpoch = epoch
            let contentType = ranges.count == 1 ? "video/mp4" : "application/octet-stream"
            photo.uploadProgress = (0, ranges.count)
            photo.videoUpload = VideoUpload(
                chunkCount: ranges.count,
                uploadChunk: { [weak self] index in
                    let chunk = try VideoPrep.readChunk(from: fileURL, range: ranges[index])
                    guard let live = await self?.liveBackend(forPairing: epoch) else {
                        throw TransportError.server("Not connected.")
                    }
                    return try await live.uploadBytes(chunk, contentType: contentType)
                },
                discard: { [weak self] id in
                    if let live = await self?.liveBackend(forPairing: epoch) { try? await live.discardPhoto(id) }
                },
                onProgress: { [weak photo] done, total in
                    Task { @MainActor in
                        photo?.uploadProgress = done >= total ? nil : (done, total)
                    }
                }
            )
        }
    }

    private struct ConnectionReplacedError: Error {}

    nonisolated private final class UploadGate<T: Sendable>: @unchecked Sendable {
        private let lock = NSLock()
        private var result: Result<T, Error>?
        private var continuation: CheckedContinuation<Result<T, Error>, Never>?

        func attach(_ continuation: CheckedContinuation<Result<T, Error>, Never>) {
            lock.lock()
            if let result {
                lock.unlock()
                continuation.resume(returning: result)
                return
            }
            self.continuation = continuation
            lock.unlock()
        }

        func finish(_ outcome: Result<T, Error>) {
            lock.lock()
            guard result == nil else { lock.unlock(); return }
            result = outcome
            let cont = continuation
            continuation = nil
            lock.unlock()
            cont?.resume(returning: outcome)
        }
    }

    /// Awaits an upload task while also waking immediately if `freshConnection()`
    /// replaces a wedged client or if the pairing changes, without blocking on an
    /// unresponsive UniFFI call.
    private func awaitUpload<T: Sendable>(
        epoch: Int,
        startedConnection: Int,
        operation: @escaping @Sendable () async throws -> T
    ) async throws -> T {
        let gate = UploadGate<T>()
        let waiterId = UUID()
        connectionWaiters[waiterId] = { gate.finish(.failure(ConnectionReplacedError())) }
        defer { connectionWaiters.removeValue(forKey: waiterId) }

        if connectionEpoch != epoch || connection != startedConnection {
            throw ConnectionReplacedError()
        }

        let opTask = Task {
            do {
                gate.finish(.success(try await operation()))
            } catch {
                gate.finish(.failure(error))
            }
        }
        let outcome = await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                gate.attach(continuation)
            }
        } onCancel: {
            opTask.cancel()
            gate.finish(.failure(CancellationError()))
        }
        opTask.cancel()
        return try outcome.get()
    }

    /// Waits for photos and videos to be up and returns their storage ids in order.
    func upload(_ photos: [PickedPhoto], forPairing expectedEpoch: Int? = nil) async throws -> (images: [String], videos: [PhoneVideoUpload]) {
        let epoch = expectedEpoch ?? connectionEpoch
        guard liveBackend(forPairing: epoch) != nil else { throw TransportError.server("Not connected.") }
        if photos.isEmpty { return ([], []) }
        var totalChunks = 0
        for item in photos {
            if case let .video(_, _, _, byteCount) = item.payload {
                guard let ranges = VideoPrep.chunkRanges(byteCount: byteCount) else {
                    throw TransportError.server("That video is too big to send.")
                }
                totalChunks += ranges.count
            }
        }
        if totalChunks > VideoPrep.maxChunksPerMessage {
            throw TransportError.server("Those videos together are too large for one message. Send them one at a time.")
        }
        // All of them at once, whatever's left to go.
        photos.forEach { startUpload($0, forPairing: epoch) }
        var imageIds: [String] = []
        var videos: [PhoneVideoUpload] = []
        for photo in photos {
            var normalRetries = 0
            var reconnectRetries = 0
            while true {
                guard liveBackend(forPairing: epoch) != nil else {
                    throw TransportError.server("Not connected.")
                }
                startUpload(photo, forPairing: epoch)
                let startedConnection = connection
                switch photo.payload {
                case .photo:
                    guard let upload = photo.upload else {
                        throw TransportError.server("Not connected.")
                    }
                    do {
                        let id = try await awaitUpload(epoch: epoch, startedConnection: startedConnection) {
                            try await upload.storageId
                        }
                        guard connectionEpoch == epoch else { throw TransportError.server("Not connected.") }
                        imageIds.append(id)
                        break
                    } catch is ConnectionReplacedError {
                        guard liveBackend(forPairing: epoch) != nil else {
                            photo.upload = nil
                            throw TransportError.server("Not connected.")
                        }
                        if upload.isCompleted, photo.uploadPairingEpoch == epoch {
                            imageIds.append(try await upload.storageId)
                            break
                        }
                        photo.upload = nil
                        guard reconnectRetries < 2 else { throw TransportError.server("Upload interrupted by reconnect.") }
                        reconnectRetries += 1
                        continue
                    } catch is CancellationError {
                        throw CancellationError()
                    } catch {
                        photo.upload = nil
                        guard normalRetries < 1, liveBackend(forPairing: epoch) != nil else { throw error }
                        normalRetries += 1
                        continue
                    }
                case .video(_, let name, _, _):
                    guard let upload = photo.videoUpload else {
                        throw TransportError.server("Not connected.")
                    }
                    do {
                        let chunks = try await awaitUpload(epoch: epoch, startedConnection: startedConnection) {
                            try await upload.storageIds
                        }
                        guard connectionEpoch == epoch else { throw TransportError.server("Not connected.") }
                        videos.append(PhoneVideoUpload(chunks: chunks, name: name))
                        break
                    } catch is ConnectionReplacedError {
                        guard liveBackend(forPairing: epoch) != nil else {
                            photo.videoUpload = nil
                            photo.uploadProgress = nil
                            throw TransportError.server("Not connected.")
                        }
                        if upload.isCompleted, photo.uploadPairingEpoch == epoch {
                            videos.append(PhoneVideoUpload(chunks: try await upload.storageIds, name: name))
                            break
                        }
                        photo.videoUpload = nil
                        photo.uploadProgress = nil
                        guard reconnectRetries < 2 else { throw TransportError.server("Upload interrupted by reconnect.") }
                        reconnectRetries += 1
                        continue
                    } catch is CancellationError {
                        throw CancellationError()
                    } catch {
                        photo.videoUpload = nil
                        photo.uploadProgress = nil
                        guard normalRetries < 1, liveBackend(forPairing: epoch) != nil else { throw error }
                        normalRetries += 1
                        continue
                    }
                }
                break
            }
        }
        return (imageIds, videos)
    }

    /// They've gone with a message, so they're the backend's to delete now.
    func sent(_ photos: [PickedPhoto]) {
        for photo in photos {
            photo.upload?.keep()
            photo.videoUpload?.keep()
            photo.uploadProgress = nil
        }
    }

    // MARK: Starting threads

    /// New threads asked for from this phone that their runner hasn't made
    /// yet, newest first. The sheet closes as soon as the backend has the
    /// request, and these stand in for them at the top of the inbox: the
    /// runner reports a new thread only once its row is in Convex, which
    /// waits behind any sync it's in the middle of, and on 7 Nov the sheet's
    /// spinner sat there 22 seconds after the M5's runner had restarted.
    private(set) var starting: [StartingThread] = []
    private var startStore: StartStore?
    private var receivedTargets = false
    var canQueueText: Bool { startStore?.supported == true }
    var startTargets: [PhoneRunner] {
        receivedTargets || !canQueueText ? runners : startStore?.targets ?? []
    }
    var canPickStartTarget: Bool { canChooseRunner || (canQueueText && startTargets.count > 1) }

    private func rememberTargets() {
        guard let apiVersion, receivedTargets else { return }
        do { try startStore?.remember(runners, supported: apiVersion >= 142) }
        catch { report(error) }
    }

    private func saveStarts() throws {
        startStore?.pending = starting.compactMap(\.textStart)
        try startStore?.save()
    }

    func queueText(_ message: String, draft: NewThreadDraft) throws -> String {
        let start = TextStart(message: message, runnerId: draft.runnerId, settings: draft.settings)
        starting.insert(StartingThread(start), at: 0)
        do { try saveStarts() } catch {
            starting.removeFirst()
            startStore?.pending.removeAll { $0.id == start.id }
            throw error
        }
        latestStart = start.id
        resumeStarts()
        return start.id
    }

    private func resumeStarts() {
        for row in starting.reversed() where row.failed == nil && startingTasks[row.id] == nil {
            if let start = row.textStart {
                switch start.delivery {
                case .accepted(let command): watchStarting(row.id, command: command)
                case .local, .submitting:
                    if connected, let client = backend as? ConvexBackend { submitStart(start, client: client) }
                case .failed: break
                }
            } else { watchStarting(row.id) }
        }
    }

    private func submitStart(_ start: TextStart, client: ConvexBackend) {
        var request = start
        let id = request.id
        guard let key = request.beginSubmission(), let i = starting.firstIndex(where: { $0.id == id }) else { return }
        starting[i].textStart = request
        do { try saveStarts() } catch {
            starting[i].textStart = start
            report(error)
            return
        }
        startingTasks[id] = Task { [weak self] in
            var delay: Duration = .seconds(1)
            while !Task.isCancelled {
                do {
                    let command = try await client.submitStart(request, key: key)
                    guard !Task.isCancelled, let self, let i = self.starting.firstIndex(where: { $0.id == id }) else { return }
                    self.starting[i].textStart?.accept(command)
                    self.persistStarts()
                    self.watchStarting(id, command: command)
                    return
                } catch {
                    guard !Task.isCancelled, let self, let i = self.starting.firstIndex(where: { $0.id == id }) else { return }
                    if case TransportError.network = error {
                        try? await Task.sleep(for: delay)
                        delay = min(delay * 2, .seconds(30))
                        continue
                    }
                    self.startingTasks[id] = nil
                    self.starting[i].failed = error.localizedDescription
                    self.starting[i].textStart?.fail(error.localizedDescription)
                    self.persistStarts()
                    self.report(error)
                    return
                }
            }
        }
    }

    private func persistStarts() {
        do { try saveStarts() } catch { report(error) }
    }

    private var startingTasks: [String: Task<Void, Never>] = [:]
    /// A thread that started soon after it was asked for, for the inbox to
    /// open as the sheet used to. One that took longer (its Mac was asleep)
    /// just turns up in the list, rather than pulling you out of what you're on.
    var justStarted: (commandId: String, threadId: String)?
    /// A failed start's sheet, to open again as it was (AppModel.retryStarting).
    var retryDraft: NewThreadDraft?
    /// Only the newest start opens by itself: an earlier one landing while
    /// you wait on the next mustn't take its place.
    private var latestStart: String?

    func started(commandId: String, message: String, draft: NewThreadDraft) {
        starting.insert(StartingThread(id: commandId, message: message, draft: draft, startedAt: .now), at: 0)
        latestStart = commandId
        watchStarting(commandId)
    }

    /// Gone from the list: a failed one dismissed, or tapped to try again.
    func dropStarting(_ id: String) {
        startingTasks.removeValue(forKey: id)?.cancel()
        starting.removeAll { $0.id == id }
        if startStore?.pending.contains(where: { $0.id == id }) == true { persistStarts() }
    }

    /// A failed one back in the new thread sheet as it was: words, photos,
    /// runner, model and effort. The photos go up again, as the backend
    /// deleted its copies with the failed command.
    func retryStarting(_ row: StartingThread) {
        dropStarting(row.id)
        for photo in row.draft.photos {
            photo.upload = nil
            photo.videoUpload = nil
            photo.uploadProgress = nil
        }
        retryDraft = row.draft
    }

    private func watchStarting(_ id: String, command: String? = nil) {
        guard let backend else { return }
        startingTasks[id]?.cancel()
        startingTasks[id] = follow(backend.command(command ?? id)) { $0.startingChanged(id, $1) }
    }

    private func startingChanged(_ id: String, _ status: CommandStatus?) {
        guard let i = starting.firstIndex(where: { $0.id == id }) else { return }
        if let threadId = status?.threadId {
            let row = starting[i]
            dropStarting(id)
            if id == latestStart, Date.now.timeIntervalSince(row.startedAt) < 60 { justStarted = (id, threadId) }
        } else if status?.state == .failed {
            starting[i].failed = status?.note ?? "The runner couldn't start it."
            if let note = starting[i].failed, starting[i].textStart != nil {
                starting[i].textStart?.fail(note)
                persistStarts()
            }
            for photo in starting[i].draft.photos { photo.upload = nil }
            startingTasks.removeValue(forKey: id)?.cancel()
        } else if status == nil || status?.state == .done {
            // The command's gone from the backend (pruned long after), or
            // done without saying which thread: nothing left to wait for,
            // and the thread, if any, is in the list.
            dropStarting(id)
        }
    }

    private var tasks: [Task<Void, Never>] = []
    @ObservationIgnored private var probeTask: Task<Void, Never>?
    @ObservationIgnored private var probeEpoch = 0
    @ObservationIgnored private var liveRunnersEpoch = 0
    @ObservationIgnored private var watchdog = ConnectionWatchdog()
    @ObservationIgnored private var networkWatcher: NetworkWatcher?
    private(set) var apnsToken: String?
    /// Bumped each time the Convex connection is rebuilt (comingBack), so
    /// views holding live queries on the old one start them again.
    private(set) var connection = 0
    /// On the sample threads (FakeBackend) rather than a real deployment:
    /// the demo from the pair screen, or `-ThreadbearFake` for screenshots.
    private(set) var isFake = false

    init() {
        let args = ProcessInfo.processInfo.arguments
        // `-ThreadbearSettings`: start on Settings, for screenshots.
        opensSettingsAtLaunch = args.contains("-ThreadbearSettings")
        opensModelPickerAtLaunch = args.contains("-ThreadbearOpenModelPicker")
        expandsLoginAtLaunch = args.contains("-ThreadbearExpandLogin")
        if args.contains("-ThreadbearFake") {
            // -ThreadbearSlowLoad: the lists answer after a few seconds, to see the loading rows.
            // -ThreadbearPictures: and a thread with pictures, "pics".
            // -ThreadbearLoginNote: and one whose login ran out and moved, "moved".
            // -ThreadbearNotes: and one with each kind of note pill, "notes" (-ThreadbearNotesOpen opens them).
            // -ThreadbearDiagrams: and one with a mermaid diagram and an html block.
            // -ThreadbearCode: and one with sql, ts and untagged code blocks, "code".
            // -ThreadbearLong: and a very long thread, "long".
            // -ThreadbearSecret: and a thread waiting on a secret card, "secret".
            // -ThreadbearRunners: the Mac asleep and two more runners, for the runner picker.
            // -ThreadbearOffline: the Mac's been asleep for hours, so messages wait, and a3 has two waiting.
            let offline = args.contains("-ThreadbearOffline")
            // -ThreadbearManyThreads: and a long inbox, a few more running and starred, to scroll.
            let fake = FakeBackend(runnerOnline: !offline, listDelay: args.contains("-ThreadbearSlowLoad") ? .seconds(6) : .zero, pictures: args.contains("-ThreadbearPictures"), long: args.contains("-ThreadbearLong"), secret: args.contains("-ThreadbearSecret"), diagrams: args.contains("-ThreadbearDiagrams"), code: args.contains("-ThreadbearCode"), runners: args.contains("-ThreadbearRunners"), queued: offline, many: args.contains("-ThreadbearManyThreads"), loginMoved: args.contains("-ThreadbearLoginNote"), notes: args.contains("-ThreadbearNotes"), tasks: args.contains("-ThreadbearTasks") || args.contains("-ThreadbearTaskWorkspace"), done: args.contains("-ThreadbearDone"))
            // -ThreadbearSlowStart: a new thread takes a minute to start, so its Starting row stays.
            if args.contains("-ThreadbearSlowStart") { fake.startDelay = .seconds(60) }
            // -ThreadbearShortInbox: one thread in the inbox, one running, one of each put away.
            if args.contains("-ThreadbearShortInbox") { fake.keepOnly(["a4", "a5", "a6", "a7"]) }
            // -ThreadbearEmptyInbox: nothing in the inbox from the start, one running.
            if args.contains("-ThreadbearEmptyInbox") { fake.keepOnly(["a5", "a6", "a7"]) }
            // -ThreadbearTaskViews: the Mac's saved task views synced, as the Tasks page's chips.
            // -ThreadbearInboxTasks: and two of them ticked for the Inbox.
            let inInbox = args.contains("-ThreadbearInboxTasks")
            if inInbox || args.contains("-ThreadbearTaskViews") { fake.showTaskViews(inInbox: inInbox) }
            // -ThreadbearPRs: and a thread whose reply links pull requests, "prs".
            if args.contains("-ThreadbearPRs") { fake.showPRs() }
            // -ThreadbearFinishSoon: the running thread's turn ends after a while, to see its row move.
            // -ThreadbearSlowAnswers: answers to cards take a few seconds to reach the "runner".
            if args.contains("-ThreadbearSlowAnswers") { fake.answerDelay = .seconds(3) }
            // -ThreadbearRefuseAnswers: and it refuses them.
            if args.contains("-ThreadbearRefuseAnswers") { fake.answerDelay = .seconds(3); fake.answersFail = true }
            // -ThreadbearSlowChanges: stars, wakes, archives, reply buttons and Stop take 30 s to reach the "runner", to see them on their way.
            if args.contains("-ThreadbearSlowChanges") { fake.changeDelay = .seconds(30) }
            // -ThreadbearRefuseChanges: and it refuses them after 3 s, to see one put back with why.
            if args.contains("-ThreadbearRefuseChanges") { fake.changeDelay = .seconds(3); fake.changesFail = true }
            // -ThreadbearNeverTaken: the "runner" never takes them, as with the Mac asleep, to see them time out.
            if args.contains("-ThreadbearNeverTaken") { fake.holdsCommands = true }
            if args.contains("-ThreadbearFinishSoon") { fake.finishRunningThread(after: .seconds(14)) }
            // -ThreadbearNewReply <text> -ThreadbearNewTurn <seconds>: what a new thread's first turn says and how long it works, for filming one.
            if let reply = UserDefaults.standard.string(forKey: "ThreadbearNewReply") { fake.newThreadReply = reply }
            // -ThreadbearRunnersAwake: with -ThreadbearRunners, the MacBook Pro's online too.
            if args.contains("-ThreadbearRunnersAwake") { fake.wakeRunners() }
            let newTurn = UserDefaults.standard.double(forKey: "ThreadbearNewTurn")
            if newTurn > 0 { fake.newThreadTurn = .seconds(newTurn) }
            connect(fake, pairing: nil)
        } else if let saved = PairingStore.load() {
            connect(ConvexBackend(deploymentURL: saved.deploymentURL, token: saved.token), pairing: saved)
        }
        #if DEBUG
        // `-ThreadbearPair <link>`: pair on launch, since the simulator asks
        // "Open in Threadbear?" for links from outside and nothing can tap it.
        if let i = args.firstIndex(of: "-ThreadbearPair"), i + 1 < args.count, let offered = Pairing.parse(args[i + 1], allowLocal: Self.allowLocalPairing) {
            Task { await pair(with: offered) }
        }
        // `-ThreadbearOpen <threadId>`: start on that thread, for screenshots.
        if let i = args.firstIndex(of: "-ThreadbearOpen"), i + 1 < args.count { openThreadId = args[i + 1] }
        if let i = args.firstIndex(of: "-ThreadbearCompose"), i + 1 < args.count { composeText = args[i + 1] }
        if let i = args.firstIndex(of: "-ThreadbearDraft"), i + 1 < args.count { draftText = args[i + 1] }
        if let i = args.firstIndex(of: "-ThreadbearSearch"), i + 1 < args.count { searchText = args[i + 1] }
        // `-ThreadbearScrollTo <threadId>`: start with the inbox scrolled to that row, to see the headings stick.
        if let i = args.firstIndex(of: "-ThreadbearScrollTo"), i + 1 < args.count { scrollToThreadId = args[i + 1] }
        // `-ThreadbearStart <text>`: start a thread with it, as the sheet's Start does.
        if let i = args.firstIndex(of: "-ThreadbearStart"), i + 1 < args.count, let backend {
            let text = args[i + 1]
            Task {
                guard let id = try? await backend.create(text: text, runnerId: nil, cwd: nil, images: [], settings: NewThreadSettings(model: nil, effort: nil)) else { return }
                started(commandId: id, message: text, draft: NewThreadDraft(text: text, photos: []))
            }
        }
        if let i = args.firstIndex(of: "-ThreadbearClip"), i + 1 < args.count { playClip(args[i + 1]) }
        // `-ThreadbearDo "star <threadId>"` (or press <threadId> <buttonId>, stop <threadId>):
        // taps it a moment after launch, for shots of a control on its way,
        // as nothing can tap the simulator.
        if let i = args.firstIndex(of: "-ThreadbearDo"), i + 1 < args.count {
            let words = args[i + 1].split(separator: " ").map(String.init)
            Task {
                try? await Task.sleep(for: .seconds(1.5))
                switch (words.first, words.count) {
                case ("star", 2): change(words[1], .star(true))
                case ("stop", 2): stop(threadId: words[1])
                case ("archive", 2): archive(words[1])
                case ("hibernate", 2): hibernate(words[1], .snooze(until: Date.now.addingTimeInterval(3600)), detail: "1 hour")
                case ("press", 3):
                    commands.start(.press(threadId: words[1], buttonId: words[2]), settle: nil,
                                   send: { try await $0.press(threadId: words[1], buttonId: words[2]) })
                default: break
                }
            }
        }
        if let i = args.firstIndex(of: "-ThreadbearPhoto"), i + 1 < args.count {
            let sample = FileManager.default.contents(atPath: args[i + 1])
            let slow = args.contains("-ThreadbearSlowPhoto")
            loadSamplePhoto = {
                if slow { try? await Task.sleep(for: .seconds(20)) }
                return sample
            }
        }
        #endif
        if !args.contains("-ThreadbearFake") {
            networkWatcher = NetworkWatcher { [weak self] in self?.networkChanged() }
        }
        Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                self?.now = .now
                self?.watchdogTick()
            }
        }
    }

    var isPaired: Bool { backend != nil && authProblem == nil }

    var sections: InboxSections { sections(of: inbox) }

    private func sections(of list: [PhoneThread]) -> InboxSections {
        let liveIds = Set(list.map(\.threadId))
        let restored = undoShelf.restoredInbox.values.filter { thread in
            !liveIds.contains(thread.threadId)
                && (commands[.unarchive(thread.threadId)].holdsChange || commands[.wake(thread.threadId)].holdsChange)
        }
        let visible = (list + restored)
            .filter { !commands[.archive($0.threadId)].holdsChange && !tucks.hidden.contains($0.threadId) }
            .map(shown)
        return InboxSections.build(visible, now: now, wakes: wakes)
    }

    /// A thread as this phone shows it: with the changes tapped here that
    /// the runner hasn't made yet (a star, read, woken, back from the
    /// archive, a new title), at once and until it's done or refused.
    func shown(_ thread: PhoneThread) -> PhoneThread {
        let id = thread.threadId
        var t = thread
        if commands[.star(id)].holdsChange, let on = commands.value(.star(id)) {
            t.starredAt = on == "on" ? (t.starredAt ?? now) : nil
        }
        // Read here: it stops wanting Mike unless asks are still open, as
        // the runner will say. Woken or brought back: the runner's wait
        // state is from before, so the phone's own rule draws it until the
        // runner sends the new one (InboxSections.legacySection).
        if commands[.markSeen(id)].holdsChange {
            t.unread = false
            t.needsYou = false
            if t.wait == .needsYou, !t.waitingOnMike { t.waitState = WaitState.done.rawValue }
        }
        if commands[.wake(id)].holdsChange {
            t.snoozedUntil = nil
            t.snoozedUntilRestart = nil
            t.waitState = nil
        }
        if commands[.unarchive(id)].holdsChange {
            t.archivedAt = nil
            t.waitState = nil
        }
        if commands[.rename(id)].holdsChange, let title = commands.value(.rename(id)) { t.title = title }
        if commands[.settings(id)].holdsChange, let pending = pendingSettings[id] {
            for item in pending {
                t = modelPickerContext(for: t).applyingOptimistic(item, to: t, now: now)
            }
        }
        return t
    }

    /// Put-away threads as a search shows them: less those brought back from
    /// here, with the changes tapped here on top (`shown`).
    func searchable(_ list: [PhoneThread]) -> [PhoneThread] {
        list.filter { !commands[.wake($0.threadId)].holdsChange && !commands[.unarchive($0.threadId)].holdsChange }.map(shown)
    }

    /// A star, wake, mark read or bring back from a row, its menu or the
    /// thread's: shown at once (`shown`), put back with why if the runner
    /// refuses it, and said if the Mac hasn't picked it up in a while.
    func change(_ threadId: String, _ change: ThreadChange) {
        let key: CommandKey, value: String?, verb: String
        switch change {
        case let .star(on): (key, value, verb) = (.star(threadId), on ? "on" : "off", on ? "star" : "unstar")
        case .wake: (key, value, verb) = (.wake(threadId), nil, "wake")
        case .markSeen: (key, value, verb) = (.markSeen(threadId), nil, "mark as read")
        case .unarchive, .unarchiveWithVerdict: (key, value, verb) = (.unarchive(threadId), nil, "bring back")
        case .archive, .archiveWithVerdict: return archive(threadId, change)
        case .snooze, .snoozeUntilRestart: return hibernate(threadId, change)
        case let .rename(title): return rename(threadId, to: title)
        case let .settings(settings): return updateSettings(threadId: threadId, change: settings)
        case let .taskClosing(taskId, on): return tickDoneTask(threadId, DoneTaskTick(.close(taskId: taskId), on: on))
        case .taskNotFinished: (key, value, verb) = (.doneTask(threadId), nil, "change that task on")
        }
        // Brought back: an archive of it from here that's done but not yet let go mustn't hide it.
        if key == .unarchive(threadId) {
            dismissUndoNotice(for: threadId)
            commands.forget(.archive(threadId))
        }
        if case .wake = change {
            dismissUndoNotice(for: threadId)
            commands.forget(.hibernate(threadId))
            tucks.undo(threadId)
        }
        // Starring again while one's on its way: the newest tap wins.
        if case .star = change, commands[key].holdsChange { commands.forget(key) }
        let serialized: Bool
        switch change {
        case .unarchive, .unarchiveWithVerdict, .wake: serialized = true
        default: serialized = false
        }
        let started = commands.start(key, value: value, send: { [weak self] backend in
            if serialized {
                guard let self else { throw CancellationError() }
                return try await self.serializedUpdate(threadId: threadId, backend: backend, change: change)
            }
            return try await backend.update(threadId: threadId, change: change)
        }) { [weak self] state in
            self?.said(state, failing: "The runner couldn't \(verb) that thread.")
        }
        if started { UISelectionFeedbackGenerator().selectionChanged() }
    }

    /// A tick on the done card's Tasks strip (docs/protocol/task-workspace.md,
    /// "On the phone and the website"): shown at once (`doneTaskTick`), one at
    /// a time, and back as it was with why if the runner refuses it.
    func tickDoneTask(_ threadId: String, _ tick: DoneTaskTick) {
        let started = commands.start(.doneTask(threadId), value: tick.value, send: { try await $0.update(threadId: threadId, change: tick.change) }) { [weak self] state in
            self?.said(state, failing: "The Mac couldn't change that task.")
        }
        if started { UISelectionFeedbackGenerator().selectionChanged() }
    }

    /// Start it in a new thread on done card follow-ups (`phone:carryOn`, API 166).
    /// Not on a thread's box on a virtual runner, which starts nothing new.
    func canCarryOn(_ thread: PhoneThread) -> Bool {
        BackendCompatibility.offersCarryOn(apiVersion: apiVersion, fake: isFake, runner: runners.first { $0.runnerId == thread.runnerId })
    }

    /// The new threads done card follow-ups were started in, this launch, by
    /// thread, card, row and words (a new card's row isn't it, even with the
    /// same words): the new thread's id, or nil when the runner didn't say.
    /// Only each thread's latest card's are kept.
    private(set) var carriedOn: [CarryOnRow: String?] = [:]

    /// Start it in a new thread: the runner makes it, pointing back here, and
    /// the phone stays on this thread (Mike may start two or three). The row
    /// spins until the runner has it, then says so with a way to open it.
    /// False when one for that row is already on its way. `failed` hears the
    /// runner refuse it (not a time-out: it may still go).
    @discardableResult
    func carryOn(_ row: CarryOnRow, failed: (() -> Void)? = nil) -> Bool {
        let started = commands.start(row.key, send: {
            try await $0.carryOn(threadId: row.threadId, index: row.index, text: row.text)
        }) { [weak self] state in
            guard let self else { return }
            switch state {
            case let .done(_, result):
                // Only older cards' go: a late one for an old card never
                // wipes a newer card's, nor goes in over it.
                let others = carriedOn.keys.filter { $0.threadId == row.threadId }.map(\.card)
                guard !CarryOnTaken.isLate(row.card, after: others) else { break }
                carriedOn = carriedOn.filter { $0.key.threadId != row.threadId || !CarryOnTaken.isLate($0.key.card, after: [row.card]) }
                carriedOn[row] = .some(result?.threadId)
            case .failed:
                failed?()
            default:
                break
            }
            said(state, failing: "The Mac couldn't start a new thread for that.")
        }
        if started { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
        return started
    }

    /// Where Start it in a new thread is for a row: starting, started, or neither.
    func carryOnState(_ row: CarryOnRow) -> CarryOnState {
        // Made first: the command stays locked a moment after it's done.
        if let made = carriedOn[row] { return .started(made) }
        let command = commands[row.key]
        if command.locked { return .starting }
        // Timed out with the backend holding it: it may yet start, so no
        // second start (and the row stays off the next message).
        if case .timedOut(id: _?, taken: _) = command { return .waiting }
        return .none
    }

    /// The Tasks strip tick on its way for a thread, if any.
    func doneTaskTick(_ threadId: String) -> DoneTaskTick? {
        let key = CommandKey.doneTask(threadId)
        guard commands[key].holdsChange else { return nil }
        return commands.value(key).flatMap(DoneTaskTick.init(value:))
    }

    /// Whether a Tasks strip tick is still to be answered: the strip takes no more taps till then.
    func doneTaskBusy(_ threadId: String) -> Bool {
        commands[.doneTask(threadId)].locked
    }

    /// Shares a thread by link, stops sharing it, or gives it a new link: the
    /// share sheet shows it at once (ThreadSharing.shown) and puts it back
    /// with why if the runner refuses.
    func share(_ thread: PhoneThread, _ request: ShareRequest) {
        let threadId = thread.threadId
        let value = ThreadSharing.value(request, replacing: thread.share?.slug)
        let started = commands.start(.share(threadId), value: value, send: { try await $0.share(threadId: threadId, request: request) }) { [weak self] state in
            self?.said(state, failing: "The Mac couldn't change how this thread is shared.")
        }
        if started { UISelectionFeedbackGenerator().selectionChanged() }
    }

    /// The share sheet's state for a thread: its row with the tap made here on top.
    func sharing(_ thread: PhoneThread) -> SharingState {
        let key = CommandKey.share(thread.threadId)
        return ThreadSharing.shown(thread.share, site: shareSite, command: commands[key], value: commands.value(key))
    }

    /// Where a command ended, said where he's looking: a refusal always, and a
    /// time-out only when the Mac looks online (asleep, the inbox says so already).
    private func said(_ state: PendingCommand, failing fallback: String) {
        if let failure = state.failure(fallback) {
            report(TransportError.server(failure))
        } else if state.isTimedOut, state.id == nil || offlineText == nil, let note = state.timedOutNote {
            lastError = note
        }
    }

    /// A thread this phone has a row for (inbox, hibernating, archived).
    func knownThread(_ id: String) -> PhoneThread? {
        inbox.first { $0.threadId == id } ?? undoShelf.restoredInbox[id] ?? hibernating.first { $0.threadId == id } ?? den.first { $0.threadId == id }
    }

    /// A pasted thread id as the `[title](thread:<id>)` link it goes in as,
    /// for a thread this phone has a row for (inbox, hibernating, archived),
    /// or nil to paste the words. Same as the Mac's composer.
    func threadReference(pasted: String) -> String? {
        let known = inbox + hibernating + den
        func title(_ id: String) -> String? { known.first { $0.threadId == id }?.title }
        guard let id = CardMentions.pastedThreadId(pasted, known: { title($0) != nil }) else { return nil }
        return CardMentions.threadReference(id: id, title: title(id) ?? "")
    }

    /// Runs `backend.update` for `threadId` after any earlier archive/hibernate/undo
    /// mutation for the same thread has finished reaching Convex, so a quick Undo
    /// can never arrive before the action it undoes.
    private func serializedUpdate(threadId: String, backend: any Backend, change: ThreadChange) async throws -> String {
        let previous = threadUpdateTail[threadId]?.task
        let send = Task<String, Error> {
            await previous?.value
            return try await backend.update(threadId: threadId, change: change)
        }
        let token = UUID()
        let waiter = Task { _ = try? await send.value }
        threadUpdateTail[threadId] = (token, waiter)
        defer {
            if threadUpdateTail[threadId]?.id == token {
                threadUpdateTail.removeValue(forKey: threadId)
            }
        }
        return try await send.value
    }

    private func showUndoNotice(threadId: String, title: String, kind: UndoNotice.Kind, inboxSnapshot: PhoneThread?) -> UInt64 {
        let notice = withAnimation(Juice.reduceMotion ? .easeOut(duration: 0.15) : .snappy(duration: 0.28)) {
            undoShelf.show(threadId: threadId, title: title, kind: kind, inboxSnapshot: inboxSnapshot)
        }
        scheduleUndoDismiss(for: notice.id, after: UndoShelf.duration)
        return notice.id
    }

    private func scheduleUndoDismiss(for noticeId: UInt64, after delay: Duration) {
        undoDismissTask?.cancel()
        undoDismissTask = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled, let self else { return }
            withAnimation(Juice.reduceMotion ? .easeOut(duration: 0.15) : .snappy(duration: 0.25)) {
                self.undoShelf.dismiss(id: noticeId)
            }
        }
    }

    func dismissUndoNotice() {
        undoDismissTask?.cancel()
        undoDismissTask = nil
        withAnimation(Juice.reduceMotion ? .easeOut(duration: 0.15) : .snappy(duration: 0.25)) {
            undoShelf.dismiss()
        }
    }

    func pauseUndoDismiss(_ paused: Bool) {
        if paused {
            undoDismissTask?.cancel()
            undoDismissTask = nil
        } else if let id = undoShelf.notice?.id {
            scheduleUndoDismiss(for: id, after: .seconds(4))
        }
    }

    private func dismissUndoNotice(for threadId: String) {
        guard undoShelf.notice?.threadId == threadId else { return }
        dismissUndoNotice()
    }

    /// Takes back the most recent archive or hibernate shown in the bottom toast.
    /// If the pre-send animation was still running, cancels it before it ever
    /// hits Convex; otherwise restores the row optimistically and sends
    /// `.unarchive` / `.wake` serialized behind the original mutation.
    func undoLastAction() {
        let pending = withAnimation(Juice.reduceMotion ? .easeOut(duration: 0.15) : .snappy(duration: 0.25)) {
            undoShelf.takeForUndo()
        }
        guard let pending else { return }
        undoDismissTask?.cancel()
        undoDismissTask = nil
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        let threadId = pending.notice.threadId
        switch pending.notice.kind {
        case .archived:
            pendingArchiveTasks.removeValue(forKey: threadId)?.cancel()
            withAnimation(.snappy(duration: 0.25)) { _ = slidingOff.remove(threadId) }
            guard pending.commandSent else { return }
            withAnimation(.snappy(duration: 0.25)) { commands.forget(.archive(threadId)) }
            let started = commands.start(.unarchive(threadId), settle: .seconds(30), send: { [weak self] backend in
                guard let self else { throw CancellationError() }
                return try await self.serializedUpdate(threadId: threadId, backend: backend, change: .unarchive)
            }) { [weak self] state in
                guard let self else { return }
                if !state.holdsChange {
                    withAnimation(.snappy(duration: 0.25)) { self.undoShelf.finishRestore(threadId: threadId) }
                }
                self.said(state, failing: "The runner couldn't bring back that thread.")
                if case .done = state, self.inbox.contains(where: { $0.threadId == threadId && $0.archivedAt == nil }) {
                    self.undoShelf.finishRestore(threadId: threadId)
                    self.commands.forget(.unarchive(threadId))
                }
            }
            if !started {
                withAnimation(.snappy(duration: 0.25)) { undoShelf.finishRestore(threadId: threadId) }
            }
        case .hibernated:
            pendingHibernateTasks.removeValue(forKey: threadId)?.cancel()
            startingHibernate.remove(threadId)
            withAnimation(.snappy(duration: 0.25)) {
                _ = sinking.remove(threadId)
                tucks.undo(threadId)
            }
            guard pending.commandSent else { return }
            withAnimation(.snappy(duration: 0.25)) { commands.forget(.hibernate(threadId)) }
            let started = commands.start(.wake(threadId), settle: .seconds(30), send: { [weak self] backend in
                guard let self else { throw CancellationError() }
                return try await self.serializedUpdate(threadId: threadId, backend: backend, change: .wake)
            }) { [weak self] state in
                guard let self else { return }
                if !state.holdsChange {
                    withAnimation(.snappy(duration: 0.25)) { self.undoShelf.finishRestore(threadId: threadId) }
                }
                self.said(state, failing: "The runner couldn't wake that thread.")
                if case .done = state, self.inbox.contains(where: { $0.threadId == threadId && !InboxSections.isSnoozed($0, now: .now) }) {
                    self.undoShelf.finishRestore(threadId: threadId)
                    self.commands.forget(.wake(threadId))
                }
            }
            if !started {
                withAnimation(.snappy(duration: 0.25)) { undoShelf.finishRestore(threadId: threadId) }
            }
        }
    }

    private func resetUndoState() {
        undoDismissTask?.cancel()
        undoDismissTask = nil
        pendingArchiveTasks.values.forEach { $0.cancel() }
        pendingArchiveTasks = [:]
        pendingHibernateTasks.values.forEach { $0.cancel() }
        pendingHibernateTasks = [:]
        startingHibernate = []
        threadUpdateTail = [:]
        undoShelf.clear()
    }

    /// Archives a thread, gone from the inbox at once. `leavingThread` is for
    /// its own page, which is popping back to the inbox: the row waits for
    /// the page to clear, then slides off where he can see it go (Mike, 31
    /// Oct). The command is only sent once the row has gone, as the runner
    /// can answer within the animation and a list update would snap it away.
    func archive(_ threadId: String, _ change: ThreadChange = .archive, leavingThread: Bool = false) {
        guard backend != nil, !commands[.archive(threadId)].locked, !slidingOff.contains(threadId),
              pendingArchiveTasks[threadId] == nil else { return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        // Hibernating threads can be archived from their page but have no inbox row to animate.
        let inboxRow = inbox.first { $0.threadId == threadId } ?? undoShelf.restoredInbox[threadId]
        let hasRow = inboxRow != nil
        let threadTitle = (inboxRow ?? knownThread(threadId)).map { title(of: $0) } ?? ""
        commands.forget(.unarchive(threadId))
        commands.forget(.wake(threadId))
        let noticeId = showUndoNotice(threadId: threadId, title: threadTitle, kind: .archived, inboxSnapshot: inboxRow)
        // Kept hidden after it's done until the inbox list drops it (or half a minute).
        let start = { [weak self] in
            guard let self else { return }
            let started = self.commands.start(.archive(threadId), settle: .seconds(30), send: { [weak self] backend in
                guard let self else { throw CancellationError() }
                return try await self.serializedUpdate(threadId: threadId, backend: backend, change: change)
            }) { [weak self] state in
                guard let self else { return }
                if case .failed = state { self.dismissUndoNotice(for: threadId) }
                self.said(state, failing: "The runner couldn't archive that thread.")
                // Done with the inbox already without it: nothing left to hide.
                if case .done = state, !self.inbox.contains(where: { $0.threadId == threadId }) { self.commands.forget(.archive(threadId)) }
            }
            if started { self.undoShelf.markCommandSent(noticeId: noticeId) }
        }
        guard hasRow, leavingThread else {
            if hasRow {
                takeOffInbox { start() }
            } else {
                start()
            }
            return
        }
        let pairing = connectionEpoch
        pendingArchiveTasks[threadId] = Task { [weak self] in
            guard let self else { return }
            defer { self.pendingArchiveTasks.removeValue(forKey: threadId) }
            try? await Task.sleep(for: .milliseconds(420))
            guard !Task.isCancelled, self.connectionEpoch == pairing else { return }
            withAnimation(.easeIn(duration: 0.24)) { _ = self.slidingOff.insert(threadId) }
            try? await Task.sleep(for: .milliseconds(240))
            guard !Task.isCancelled, self.connectionEpoch == pairing else {
                self.slidingOff.remove(threadId)
                return
            }
            // The Mac may have archived it during the wait; an id that's not
            // in the list would never get cleared by the next list update.
            if self.inbox.contains(where: { $0.threadId == threadId }) {
                self.takeOffInbox { start() }
            } else {
                start()
            }
            self.slidingOff.remove(threadId)
        }
    }

    /// The button tapped on a card whose answer is on its way: kept here
    /// rather than in the card, so leaving the thread and coming back doesn't
    /// offer the buttons again meanwhile. Nil once it's let go, refused or
    /// timed out (the Mac hasn't picked it up: it can be tapped again).
    func cardAnswer(_ approvalId: String) -> String? {
        commands[.card(approvalId)].locked ? commands.value(.card(approvalId)) : nil
    }

    /// A secret card's answer that didn't go through, and which it was
    /// ("save" or "decline"), for the card to say so, even opened again later.
    func refusedSecret(_ approvalId: String) -> String? {
        commands[.card(approvalId)].isFailed ? commands.value(.card(approvalId)) : nil
    }

    /// Sends a card's answer with its button spinning. False if one's already
    /// on its way. The spinner stays until the card goes (five seconds after
    /// it's done at most); it stops if the runner refuses (ThreadView says
    /// why under the transcript, from `sent`; a secret card in its own
    /// words), or if the Mac hasn't picked it up in time, which is said, and
    /// the card can be answered again.
    @discardableResult
    func answerCard(_ approvalId: String, choice: String, secret: Bool = false,
                    send: @escaping @Sendable (any Backend) async throws -> String, sent: @escaping (String) -> Void = { _ in }) -> Bool {
        commands.start(.card(approvalId), value: choice, settle: .seconds(5), send: send, then: { [weak self] state in
            // A secret card says a refusal in its own words (refusedSecret).
            if secret, !state.isTimedOut { return }
            self?.said(state, failing: "The runner couldn't take that answer.")
        }, sent: sent)
    }

    /// Hibernates a thread, as `archive` archives one, but the row sinks rather
    /// than slides: archive goes sideways, this goes down towards its heading,
    /// whose count rolls on and whose moon bounces as the row leaves. A starred
    /// thread stays under Starred with a moon, and one only waiting on a schedule
    /// is under Hibernating already, so neither has anywhere to sink to.
    func hibernate(_ threadId: String, _ change: ThreadChange, detail: String? = nil, leavingThread: Bool = false) {
        guard backend != nil, !commands[.archive(threadId)].holdsChange, !slidingOff.contains(threadId),
              !sinking.contains(threadId), !tucks.hidden.contains(threadId), !commands[.hibernate(threadId)].locked,
              !startingHibernate.contains(threadId), pendingHibernateTasks[threadId] == nil else { return }
        // Taken at once: a second tap in the moment before the row starts to
        // sink would tuck it twice, and the heading's count would stay one up.
        startingHibernate.insert(threadId)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        func hasRow() -> Bool { (sections.inbox + sections.running).contains { $0.threadId == threadId } }
        let sinks = hasRow()
        let inboxRow = sinks ? (inbox.first { $0.threadId == threadId } ?? undoShelf.restoredInbox[threadId]) : nil
        let threadTitle = (inboxRow ?? knownThread(threadId)).map { title(of: $0) } ?? ""
        commands.forget(.wake(threadId))
        let noticeId = showUndoNotice(
            threadId: threadId,
            title: threadTitle,
            kind: .hibernated(detail: UndoNotice.hibernateDetail(for: change, explicit: detail)),
            inboxSnapshot: inboxRow
        )
        let sendHibernate = { [weak self] in
            guard let self else { return }
            let started = self.commands.start(.hibernate(threadId), send: { [weak self] backend in
                guard let self else { throw CancellationError() }
                return try await self.serializedUpdate(threadId: threadId, backend: backend, change: change)
            }) { [weak self] state in
                guard let self else { return }
                if !state.holdsChange { withAnimation(.snappy(duration: 0.25)) { self.tucks.undo(threadId) } }
                if case .failed = state { self.dismissUndoNotice(for: threadId) }
                self.said(state, failing: "The runner couldn't hibernate that thread.")
            }
            if started { self.undoShelf.markCommandSent(noticeId: noticeId) }
        }
        guard sinks else {
            startingHibernate.remove(threadId)
            sendHibernate()
            return
        }
        let pairing = connectionEpoch
        pendingHibernateTasks[threadId] = Task { [weak self] in
            guard let self else { return }
            defer {
                self.startingHibernate.remove(threadId)
                self.pendingHibernateTasks.removeValue(forKey: threadId)
            }
            try? await Task.sleep(for: .milliseconds(280))
            guard !Task.isCancelled, self.connectionEpoch == pairing else { return }
            if leavingThread {
                // SwiftUI holds the page's dismiss until the dialog has
                // gone, which can be half a second, so the wait for the
                // page to clear starts when it really starts to leave.
                let giveUp = Date.now.addingTimeInterval(1.5)
                while self.threadOpen, Date.now < giveUp, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(30)) }
                try? await Task.sleep(for: .milliseconds(420))
            }
            // Unpaired, left the demo, or undone meanwhile: nothing of it stays.
            guard !Task.isCancelled, self.connectionEpoch == pairing else { return }
            withAnimation(.easeIn(duration: 0.24)) { _ = self.sinking.insert(threadId) }
            try? await Task.sleep(for: .milliseconds(240))
            guard !Task.isCancelled, self.connectionEpoch == pairing else {
                self.sinking.remove(threadId)
                return
            }
            // The Mac may have moved it during the wait; `tucks` only
            // lets go of an id when a list update says so.
            if (self.sections.inbox + self.sections.running).contains(where: { $0.threadId == threadId }) {
                self.takeOffInbox { self.tucks.tuck(threadId) }
            }
            // Not until it's collapsed: back at full opacity, the row
            // going away would show again on its way out.
            Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(300))
                guard let self, !self.startingHibernate.contains(threadId) else { return }
                self.sinking.remove(threadId)
            }
            sendHibernate()
        }
    }

    /// A row he's taken away collapsing, which may be the last: only this
    /// counts as clearing the inbox, so the bear never waves at a launch or when
    /// the Mac empties it.
    private func takeOffInbox(_ change: () -> Void) {
        let before = sections
        withAnimation(.snappy(duration: 0.25)) {
            change()
            // In the same breath, as the empty view reads it when it's made.
            inboxCleared.note(before: before, after: sections, now: .now)
        }
    }

    /// Whether to wave, once: the empty view asks as it appears.
    func takeInboxCleared() -> Bool { inboxCleared.take(now: .now) }

    func toggle(_ section: PhoneSection) {
        folds.toggle(section)
        UserDefaults.standard.set(folds.saved, forKey: "foldedSections")
        followLists()
    }

    func setSearching(_ on: Bool) {
        guard on != searching else { return }
        searching = on
        followLists()
    }

    /// How many threads a folded heading hides: the list when it's loaded,
    /// else phone:counts'. Nil when neither knows.
    func count(_ section: PhoneSection) -> Int? {
        switch section {
        case .starred: sections.starred.count
        case .inbox: sections.inbox.count
        case .running: sections.running.count
        // Folded, the snoozed ones aren't loaded, but the scheduled ones come
        // from the inbox list, so they're added to phone:counts' number.
        case .hibernating: (loaded.contains(.hibernating) ? hibernatingRows.count : (counts?.hibernating).map { $0 + sections.scheduled.count }).map { $0 + tucks.uncounted }
        // The den list is capped at 100; the count isn't.
        case .archived: counts?.den ?? (loaded.contains(.den) ? den.count : nil)
        }
    }

    /// Under Hibernating: the threads waiting on a schedule and the snoozed
    /// ones, soonest to wake first, as on the Mac.
    var hibernatingRows: [PhoneThread] {
        InboxSections.hibernating(scheduled: sections.scheduled, snoozed: loaded.contains(.hibernating) ? hibernating.filter { !commands[.wake($0.threadId)].holdsChange && !commands[.archive($0.threadId)].holdsChange }.map(shown) : [], wakes: wakes)
    }

    func threads(_ section: PhoneSection) -> [PhoneThread] {
        switch section {
        case .starred: sections.starred
        case .inbox: sections.inbox
        case .running: sections.running
        case .hibernating: hibernatingRows
        // Brought back from here: gone from the list at once, as a swipe that
        // only snapped back looked as if it hadn't taken.
        case .archived: den.filter { !commands[.unarchive($0.threadId)].holdsChange }.map(shown)
        }
    }

    /// Rows on their way to a new heading, whose tick or dot waits until they're
    /// there: it's the row arriving that says the thread's finished.
    private(set) var landing: Set<String> = []

    /// Rows flying from one heading to another over the list (RowFlight.swift),
    /// each hiding its real row until it's there.
    private(set) var flights: [String: RowFlight] = [:]
    @ObservationIgnored let rowFrames = RowFrames()

    /// The moving rows that can fly: those on show now, or under a folded
    /// heading that is. None under Reduce Motion, or with a thread open over the
    /// list, where the change just happens.
    private func flights(for moves: [String: InboxMove], in list: [PhoneThread]) -> [String: RowFlight] {
        guard Juice.rows != nil, !threadOpen else { return [:] }
        var flights: [String: RowFlight] = [:]
        for (id, move) in moves where !(folds.isFolded(move.from) && folds.isFolded(move.to)) {
            guard let thread = list.first(where: { $0.threadId == id }) else { continue }
            if !folds.isFolded(move.from), let from = rowFrames.visible(RowFrames.row(id, under: move.from)) {
                flights[id] = RowFlight(id: id, thread: thread, move: move, from: from, fromHeading: false)
            } else if folds.isFolded(move.from), let from = rowFrames.visible(RowFrames.heading(move.from)) {
                flights[id] = RowFlight(id: id, thread: thread, move: move, from: from, fromHeading: true)
            }
        }
        return flights
    }

    /// A row's there: its real one shows in place of the picture, and its tick
    /// or dot pops in.
    func endFlight(_ id: String) {
        guard flights.removeValue(forKey: id) != nil else { return }
        withAnimation(Juice.pop) { _ = landing.remove(id) }
    }

    private func popMarksAfterLanding(flying: Set<String>) {
        Task {
            try? await Task.sleep(for: Juice.landing)
            // A row still flying pops its own when it lands.
            withAnimation(Juice.pop) { landing = landing.filter { flights[$0] != nil } }
            // However its flight went, never leave a row hidden.
            try? await Task.sleep(for: .seconds(1))
            for id in flying { endFlight(id) }
        }
    }

    /// Starts a subscription for each list now wanted and stops the rest,
    /// dropping what a stopped one had so it isn't shown stale later.
    private func followLists() {
        guard let backend else { return }
        let wanted = folds.views(searching: searching)
        for (view, task) in listTasks where !wanted.contains(view) {
            task.cancel()
            listTasks[view] = nil
            loaded.remove(view)
            switch view {
            case .inbox: inbox = []
            case .hibernating: hibernating = []
            case .den: den = []
            }
        }
        for view in wanted where listTasks[view] == nil {
            let usesChanges = view == .inbox && (apiVersion ?? 0) >= BackendCompatibility.threadChangesAPIVersion
            listTasks[view] = follow(usesChanges ? backend.inboxChanges() : backend.threads(view)) { model, list in
                model.pinRunners(list)
                switch view {
                case .inbox:
                    // Watching the phone while the Mac works, a row gliding up is
                    // a thread finishing. Only for a change of heading, and not
                    // the first answer, so a title or a working line changing
                    // leaves the list still under his thumb.
                    let (old, new) = (model.sections, model.sections(of: list))
                    let glides = model.loaded.contains(.inbox) && old.changedHeadings(to: new)
                    // Outside the animation, so the pictures are there at once,
                    // over the rows they stand in for.
                    let flying = glides ? model.flights(for: old.moves(to: new), in: list) : [:]
                    model.flights.merge(flying) { $1 }
                    withAnimation(glides ? Juice.rows : nil) {
                        model.inbox = list
                        // Gone from the list once done: let go, so a later unarchive shows.
                        let ids = Set(list.map(\.threadId))
                        let awakeIds = Set(list.filter { $0.archivedAt == nil && !InboxSections.isSnoozed($0, now: .now) }.map(\.threadId))
                        model.undoShelf.inboxArrived(
                            list,
                            now: .now,
                            stillHolding: { id in model.commands[.unarchive(id)].holdsChange || model.commands[.wake(id)].holdsChange },
                            isDone: { id in
                                if case .done = model.commands[.unarchive(id)] { return true }
                                if case .done = model.commands[.wake(id)] { return true }
                                return false
                            }
                        )
                        model.commands.forget { key in
                            switch key {
                            case let .archive(id):
                                if !ids.contains(id), case .done = model.commands[key] { return true }
                            case let .unarchive(id):
                                if awakeIds.contains(id), case .done = model.commands[key] { return true }
                            case let .wake(id):
                                if awakeIds.contains(id), case .done = model.commands[key] { return true }
                            default: break
                            }
                            return false
                        }
                        model.tucks.inboxArrived(list, now: .now)
                        if glides { model.landing.formUnion(old.landed(in: new)) }
                    }
                    if glides { model.popMarksAfterLanding(flying: Set(flying.keys)) }
                    model.inboxAnswers += 1
                    // Notifications for threads that no longer need you come down,
                    // while keeping notifications for any pending page access requests.
                    if !model.isFake {
                        var needing = Set(list.filter(\.needsYou).map(\.threadId))
                        for req in model.artifactAccessRequests {
                            if let pushId = req.pushId { needing.insert(pushId) }
                        }
                        let keepPrefix = model.accessRequestsLoaded ? nil : "artifact-access-"
                        Task { await DeliveredNotifications.keepOnly(needingYou: needing, keepPrefix: keepPrefix) }
                    }
                case .hibernating: model.hibernating = list
                case .den: model.den = list
                }
                model.loaded.insert(view)
            }
        }
    }

    /// "Mac offline since 10:42" when no runner has checked in for three
    /// minutes. Things done meanwhile wait until it's back.
    var offlineText: String? {
        guard !runners.isEmpty, !runners.contains(where: { $0.isOnline(at: now) }) else { return nil }
        let newest = runners.max { $0.lastSeenAt < $1.lastSeenAt }!
        let name = runners.count == 1 ? "Mac" : newest.name
        return "\(name) offline since \(RelativeTime.clock(newest.lastSeenAt, now: now))"
    }

    /// A thread's project: the one with that id on the thread's own runner.
    func project(_ id: String, runnerId: String) -> PhoneProject? { projects[Self.projectKey(runnerId: runnerId, id: id)] }

    static func projectKey(runnerId: String, id: String) -> String { "\(runnerId)\n\(id)" }

    func runnerName(_ runnerId: String) -> String? {
        runners.count > 1 ? runners.first { $0.runnerId == runnerId }?.name : nil
    }

    // MARK: Pairing

    #if DEBUG
    /// `-ThreadbearClip`'s steps: about 4 s on the inbox first, so people
    /// can see where they are, and a beat on the words before Start.
    private func playClip(_ text: String) {
        let clock = { (step: String) in print("CLIP \(step) \(Date.now.timeIntervalSince1970)") }
        Task {
            clock("launch")
            try? await Task.sleep(for: .seconds(4))
            clock("compose")
            composeText = ""
            try? await Task.sleep(for: .seconds(1.2))
            clock("type")
            for end in text.indices.dropFirst() + [text.endIndex] {
                clipTyped = String(text[..<end])
                try? await Task.sleep(for: .milliseconds(Int.random(in: 45...110)))
            }
            try? await Task.sleep(for: .seconds(1.6))
            clock("start")
            clipStartTaps += 1
        }
    }
    private static let allowLocalPairing = true // the simulator against `npx convex dev` on this Mac
    #else
    private static let allowLocalPairing = false
    #endif

    /// A pairing link waiting for Mike's yes (ThreadbearApp's alert).
    let pairingGate = PairingGate()
    /// A yes is being checked with the server, for the pair screen's spinner.
    private(set) var isPairing = false

    /// Every pairing code or link, from the pair screen's scanner, the
    /// clipboard or another app, starts here: it's held for a yes and nothing
    /// is saved yet, paired or not (an expired token used to let a link
    /// straight in). One another app opened is never taken (Daybreak 127).
    func askToPair(_ text: String, from source: PairingSource) {
        lastError = nil
        switch pairingGate.ask(text, from: source, allowLocal: Self.allowLocalPairing, current: pairing ?? PairingStore.load(),
                               keys: { Self.runnerKeys(for: $0) }) {
        case .asking: break
        case .notPairing: lastError = "That isn't a Threadbear pairing code."
        case .busy: lastError = "Answer the pairing question first, then scan the code again."
        case .oldLink: lastError = "That code is from an older Threadbear on your Mac, which puts the phone's token in it. Update Threadbear on your Mac, then show the code again."
        case .opened: lastError = "Threadbear doesn't pair from links other apps open. Scan the code on your Mac from Threadbear's own pairing screen instead."
        }
    }

    /// Mike said yes to `shown`. Synchronous, so the request is taken before
    /// the alert's dismissal cancels the gate.
    func acceptPairing(_ shown: PairingRequest) {
        pairingGate.accept(shown) { [weak self] request in await self?.pair(with: request.pairing) }
    }

    /// From a pairing Mike said yes to (or `-ThreadbearPair` in a Debug
    /// build): trades its one-use code for the token, if it has one, and
    /// checks the token works before keeping it.
    private func pair(with offered: Pairing) async {
        isPairing = true
        defer { isPairing = false }
        let transport = ConvexMobileTransport(deploymentURL: offered.deploymentURL)
        let pairing: Pairing
        do {
            pairing = try await offered.claimed(with: transport)
        } catch {
            lastError = "The server didn't take that pairing code: \(error.localizedDescription)"
            return
        }
        let backend = ConvexBackend(
            transport: transport,
            token: pairing.token,
            queryHTTP: ConvexBackend.urlSessionQuery(deploymentURL: pairing.deploymentURL)
        )
        do {
            _ = try await backend.me()
            PairingStore.save(pairing)
            // The Macs a secret may be sealed to: only these, from the QR
            // code the Mac drew, never ones the mirror names.
            RunnerKeyPins.pinFromPairing(pairing.runnerKeys, in: Self.runnerKeys(for: pairing))
            connectionEpoch += 1
            notifyConnectionWaiters()
            connect(backend, pairing: pairing)
        } catch {
            lastError = "The server didn't accept that token: \(error.localizedDescription)"
        }
    }

    /// "Look around with sample threads" on the pair screen. The app is no
    /// use until it's paired with a Mac, so this is how App Review (and
    /// anyone curious) sees it working, on made-up threads that never leave
    /// the phone. Not remembered: a relaunch goes back to pairing.
    func startDemo() {
        lastError = nil
        connectionEpoch += 1
        notifyConnectionWaiters()
        connect(FakeBackend(), pairing: nil)
    }

    /// Back to the pair screen. A pairing saved before the demo (one whose
    /// token was refused) is left as it was.
    func leaveDemo() {
        stop()
        watchdog.reset()
        resetStarredSync()
        starredModels = UserDefaults.standard.stringArray(forKey: "starredModels") ?? []
        resetUserPrefsSync()
        recentSlashCommands = UserDefaults.standard.stringArray(forKey: "recentSlashCommands") ?? []
        lastPickerPrefs = Self.loadLocalLastPicker()
        accentChoice = AccentChoice.fromName(UserDefaults.standard.string(forKey: "accentChoice"))
        backend = nil
        commands.use(nil)
        connectionEpoch += 1
        notifyConnectionWaiters()
        resetUndoState()
        slidingOff = []
        sinking = []
        starting = []
        isFake = false
        runners = []
        projects = [:]
        accounts = []
        inbox = []
        tucks = Tucks()
        hibernating = []
        den = []
        wakes = [:]
        counts = nil
        loaded = []
        artifactAccessRequests = []
        accessRequestsLoaded = false
        resolvingAccessRequests = [:]
        accessRequestError = nil
    }

    func unpair() {
        resetStarredSync()
        resetUserPrefsSync()
        clearLocalSyncedPrefs()
        UserDefaults.standard.removeObject(forKey: "syncedPrefsDeploymentURL")
        startStore = nil
        do { try StartStore.clear() } catch { report(error) }
        PairingStore.clear()
        // Pairing again keeps the runner keys its link carries afresh.
        KeychainRunnerKeyStore.clearAll()
        pinnedThreads = []
        stop()
        watchdog.reset()
        backend = nil
        commands.use(nil)
        connectionEpoch += 1
        notifyConnectionWaiters()
        resetUndoState()
        slidingOff = []
        sinking = []
        starting = []
        pendingSettings = [:]
        pairing = nil
        authProblem = nil
        backendProblem = nil
        apiVersion = nil
        siteSaid = nil
        runners = []
        projects = [:]
        accounts = []
        inbox = []
        tucks = Tucks()
        hibernating = []
        den = []
        wakes = [:]
        counts = nil
        loaded = []
        artifactAccessRequests = []
        accessRequestsLoaded = false
        resolvingAccessRequests = [:]
        accessRequestError = nil
    }

    func wentToBackground() {
        cancelProbe()
        watchdog.wentToBackground(at: .now)
    }

    /// iOS suspends the app soon after it leaves the screen, and the
    /// WebSocket under convex-swift doesn't come back from that: the lists
    /// already showing stay as they were, and anything subscribed afterwards
    /// (opening a thread) waits forever, with no "Reconnecting…" because the
    /// client still thinks it's connected. Mike, 31 Oct: the inbox showed but
    /// no thread opened, and not one phone call had reached Convex in two
    /// hours. So back from the background, a fresh client (or a probe if the
    /// stay was brief and live updates look stale).
    func comingBack() {
        guard !isFake, backend != nil, authProblem == nil else {
            _ = watchdog.cameToForeground(runners: runners, connected: connected, at: .now)
            return
        }
        let action = watchdog.cameToForeground(runners: runners, connected: connected, at: .now)
        applyWatchdog(action, automatic: false)
    }

    private func networkChanged() {
        guard !isFake, backend != nil, authProblem == nil else { return }
        let action = watchdog.networkChanged(at: .now)
        applyWatchdog(action, automatic: false)
    }

    private func watchdogTick() {
        guard !isFake, backend != nil, authProblem == nil else { return }
        let action = watchdog.tick(runners: runners, connected: connected, at: .now)
        applyWatchdog(action, automatic: true)
    }

    private func applyWatchdog(_ action: ConnectionWatchdog.Action, automatic: Bool) {
        switch action {
        case .none:
            break
        case .reconnect:
            _ = freshConnection(automatic: automatic)
        case .probe:
            runProbe()
        }
    }

    private func cancelProbe() {
        probeEpoch += 1
        probeTask?.cancel()
        probeTask = nil
    }

    private func runProbe() {
        guard !isFake, let backend else { return }
        cancelProbe()
        let epoch = probeEpoch
        let deliveredEpoch = liveRunnersEpoch
        probeTask = Task { [weak self] in
            let outcome = await Self.probeRunners(backend: backend, timeout: ConnectionWatchdog.probeTimeout)
            guard !Task.isCancelled, let self, self.probeEpoch == epoch, !self.isFake, self.authProblem == nil else { return }
            self.probeTask = nil
            let previous = self.runners
            let now = Date.now
            let action: ConnectionWatchdog.Action
            switch outcome {
            case let .answered(fresh):
                action = self.watchdog.probeFinished(.answered(fresh), currentRunners: previous, at: now)
                if self.liveRunnersEpoch == deliveredEpoch, ConnectionWatchdog.hasNewerRunners(fresh, than: previous) {
                    self.receiveRunners(fresh)
                }
            case let .unauthorized(message):
                _ = self.watchdog.probeFinished(.unauthorized, currentRunners: previous, at: now)
                self.authProblem = message
                self.commands.clear()
                return
            case .failed:
                action = self.watchdog.probeFinished(.failed, currentRunners: previous, at: now)
            }
            self.applyWatchdog(action, automatic: true)
        }
    }

    private enum ProbeOutcome: Sendable {
        case answered([PhoneRunner])
        case unauthorized(String)
        case failed
    }

    /// Races a one-shot `phone:runners` query against `timeout` without waiting
    /// on a wedged UniFFI call that ignores Swift task cancellation.
    nonisolated private static func probeRunners(backend: any Backend, timeout: TimeInterval) async -> ProbeOutcome {
        final class Gate: @unchecked Sendable {
            private let lock = NSLock()
            private var result: ProbeOutcome?
            private var continuation: CheckedContinuation<ProbeOutcome, Never>?

            func attach(_ continuation: CheckedContinuation<ProbeOutcome, Never>) {
                lock.lock()
                if let result {
                    lock.unlock()
                    continuation.resume(returning: result)
                    return
                }
                self.continuation = continuation
                lock.unlock()
            }

            func finish(_ outcome: ProbeOutcome) {
                lock.lock()
                guard result == nil else { lock.unlock(); return }
                result = outcome
                let cont = continuation
                continuation = nil
                lock.unlock()
                cont?.resume(returning: outcome)
            }
        }

        let gate = Gate()
        let queryTask = Task {
            do {
                let list = try await backend.runnersSnapshot()
                gate.finish(.answered(list))
            } catch TransportError.unauthorized(let message) {
                gate.finish(.unauthorized(message))
            } catch {
                gate.finish(.failed)
            }
        }
        let timerTask = Task {
            try? await Task.sleep(for: .seconds(timeout))
            queryTask.cancel()
            gate.finish(.failed)
        }
        let result = await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                gate.attach(continuation)
            }
        } onCancel: {
            queryTask.cancel()
            timerTask.cancel()
            gate.finish(.failed)
        }
        timerTask.cancel()
        queryTask.cancel()
        return result
    }

    /// Pulling the inbox down: a fresh Convex client, as coming back from the
    /// background has, and back once the inbox has answered on it (or a few
    /// seconds have gone), so the list holds open while it really reconnects.
    /// It used to wait 400 ms and do nothing. The demo follows its sample
    /// threads again, as there's no client to replace.
    func reconnect() async {
        let answered = inboxAnswers
        guard freshConnection(automatic: false) else { return }
        let giveUp = Date.now.addingTimeInterval(6)
        while inboxAnswers == answered, Date.now < giveUp { try? await Task.sleep(for: .milliseconds(50)) }
    }

    /// Answers the inbox list has had, on any connection, for `reconnect`.
    @ObservationIgnored private var inboxAnswers = 0

    @discardableResult
    private func freshConnection(automatic: Bool = false) -> Bool {
        guard authProblem == nil, let backend else { return false }
        let kept = loaded
        if isFake {
            connect(backend, pairing: nil, registerPush: false, automatic: automatic)
        } else {
            guard let pairing else { return false }
            connect(ConvexBackend(deploymentURL: pairing.deploymentURL, token: pairing.token), pairing: pairing, registerPush: false, automatic: automatic)
        }
        // What's on screen stays until the fresh answers replace it, rather
        // than flashing the loading rows.
        loaded = kept
        connection += 1
        notifyConnectionWaiters()
        return true
    }

    private func connect(_ backend: any Backend, pairing: Pairing?, registerPush: Bool = true, automatic: Bool = false) {
        stop()
        // Another deployment (or the demo) has its own pins.
        pinnedThreads = []
        self.backend = backend
        // Commands still waiting follow on the new client (a fresh connection),
        // or let go when it's another pairing or the demo.
        if self.pairing?.deploymentURL != pairing?.deploymentURL || (backend is FakeBackend) != isFake { commands.use(nil) }
        commands.unauthorized = { [weak self] message in
            self?.cancelProbe()
            self?.watchdog.authRejected()
            self?.authProblem = message
            // Back to pairing: nothing waits on the refused token any more.
            self?.commands.clear()
        }
        commands.use(backend)
        let previousURL = self.pairing?.deploymentURL.absoluteString
            ?? UserDefaults.standard.string(forKey: "syncedPrefsDeploymentURL")
        let nextURL = pairing?.deploymentURL.absoluteString
        let sameDeployment = !isFake && nextURL != nil && nextURL == previousURL
        if self.pairing != pairing || (backend is FakeBackend) != isFake {
            startStore = nil
            starting = []
            latestStart = nil
            retryDraft = nil
            justStarted = nil
            runners = []
            apiVersion = nil
            receivedTargets = false
            if let pairing {
                do {
                    startStore = try StartStore.load(pairing)
                    starting = startStore?.pending.map { StartingThread($0) } ?? []
                } catch { report(error) }
            }
        }
        connected = backend is FakeBackend
        self.pairing = pairing
        isFake = backend is FakeBackend
        authProblem = nil
        resetStarredSync()
        resetUserPrefsSync(preservePending: sameDeployment)
        if !isFake {
            if let nextURL, let previousURL, nextURL != previousURL {
                clearLocalSyncedPrefs()
            }
            if let nextURL {
                UserDefaults.standard.set(nextURL, forKey: "syncedPrefsDeploymentURL")
            }
            watchdog.connectionStarted(at: .now, automatic: automatic)
        } else {
            watchdog.reset()
            starredModels = []
            recentSlashCommands = []
            lastPickerPrefs = LastPickerPrefs()
            accentChoice = .system
        }
        tasks.append(follow(backend.runners()) { model, list in
            model.liveRunnersEpoch += 1
            model.receiveRunners(list)
            model.receivedTargets = true
            model.rememberTargets()
            if !model.isFake { model.watchdog.runnersDelivered(list, at: .now) }
        })
        tasks.append(follow(backend.projects()) { model, list in
            model.projects = Dictionary(list.map { (AppModel.projectKey(runnerId: $0.runnerId ?? "", id: $0.id), $0) }, uniquingKeysWith: { first, _ in first })
        })
        loaded = []
        followLists()
        tasks.append(follow(backend.accounts()) { $0.accounts = $1 })
        tasks.append(Task { [weak self] in
            for await up in backend.connectionStates() {
                guard !Task.isCancelled else { return }
                self?.connected = up
                if up { self?.resumeStarts() }
            }
        })
        tasks.append(Task { [weak self] in
            guard let identity = try? await backend.me() else {
                // Can't tell how new the backend is: the whole list works on any.
                if !Task.isCancelled, let self { self.followWakes(backend, small: false) }
                return
            }
            // Once the version's known, so a backend from before 45 isn't
            // asked for phone:wakes, and one since never reads every schedule
            // whole (Backend.wakes says why).
            if !Task.isCancelled, let self { self.followWakes(backend, small: (identity.apiVersion ?? 0) >= BackendCompatibility.wakesAPIVersion) }
            guard !Task.isCancelled else { return }
            self?.backendProblem = BackendCompatibility.problem(identity)
            self?.apiVersion = identity.apiVersion ?? 0
            self?.rememberTargets()
            self?.siteSaid = identity.site
            // The inbox started before this was known: over to following its
            // changes. The list on screen stays until the new one answers.
            if (identity.apiVersion ?? 0) >= BackendCompatibility.threadChangesAPIVersion, !Task.isCancelled, let self {
                self.listTasks[.inbox]?.cancel()
                self.listTasks[.inbox] = nil
                self.followLists()
            }
            // An older backend has no phone:counts, and asking would only
            // fail and retry.
            if (identity.apiVersion ?? 0) >= BackendCompatibility.countsAPIVersion, !Task.isCancelled, let self {
                self.tasks.append(self.follow(backend.counts()) { model, counts in
                    model.tucks.countsArrived(old: model.counts?.hibernating, new: counts.hibernating)
                    model.counts = counts
                })
            }
            if (identity.apiVersion ?? 0) >= BackendCompatibility.starredModelsAPIVersion, !Task.isCancelled, let self {
                self.tasks.append(self.follow(backend.starredModels()) { model, remote in
                    model.receiveStarredModels(remote)
                })
            }
            if (identity.apiVersion ?? 0) >= BackendCompatibility.userPrefsAPIVersion, !Task.isCancelled, let self {
                if let pending = self.pendingReconnectUserPrefs {
                    self.pendingReconnectUserPrefs = nil
                    self.enqueueUserPrefsSave(pending.patch, onlyIfUnset: false, baseline: pending.baseline)
                }
                self.tasks.append(self.follow(backend.userPrefs()) { model, remote in
                    model.receiveUserPrefs(remote)
                })
            }
            if (identity.apiVersion ?? 0) >= BackendCompatibility.artifactAccessRequestsAPIVersion, !Task.isCancelled, let self {
                self.tasks.append(self.follow(backend.artifactAccessRequests()) { model, list in
                    model.artifactAccessRequests = list
                    model.accessRequestsLoaded = true
                    let live = Set(list.map(\.id))
                    model.resolvingAccessRequests = model.resolvingAccessRequests.filter { live.contains($0.key) }
                })
            }
        })
        resumeStarts()
        if registerPush, let apnsToken { register(apnsToken) }
    }

    /// Which threads a schedule will message, for the Hibernating section.
    private func followWakes(_ backend: any Backend, small: Bool) {
        tasks.append(follow(small ? backend.wakes() : backend.schedules()) { $0.wakes = InboxSections.wakes($1) })
    }

    func resolveArtifactAccessRequest(_ req: ArtifactAccessRequest, makePublic: Bool) {
        guard let backend, resolvingAccessRequests[req.id] == nil else { return }
        accessRequestError = nil
        resolvingAccessRequests[req.id] = makePublic
        Task { [weak self] in
            do {
                let outcome = try await backend.resolveArtifactAccessRequest(
                    id: req.id,
                    makePublic: makePublic,
                    expectedUpdatedAt: makePublic ? req.artifactUpdatedAt : nil
                )
                await MainActor.run {
                    guard let self else { return }
                    self.resolvingAccessRequests.removeValue(forKey: req.id)
                    if !outcome.ok {
                        self.accessRequestError = outcome.error ?? "Could not update page access."
                    } else if outcome.visibility == "public" {
                        self.artifactAccessRequests.removeAll { $0.slug == req.slug }
                        if let pushId = req.pushId {
                            Task { await DeliveredNotifications.clear(threadId: pushId) }
                        }
                    } else {
                        self.artifactAccessRequests.removeAll { $0.id == req.id }
                        if !makePublic, outcome.changed, let pushId = req.pushId {
                            Task { await DeliveredNotifications.clear(threadId: pushId) }
                        }
                    }
                }
            } catch {
                await MainActor.run {
                    guard let self else { return }
                    self.resolvingAccessRequests.removeValue(forKey: req.id)
                    self.accessRequestError = error.localizedDescription
                }
            }
        }
    }

    private func stop() {
        cancelProbe()
        tasks.forEach { $0.cancel() }
        tasks = []
        // Followed again on the new connection (connect), unless it's unpairing.
        startingTasks.values.forEach { $0.cancel() }
        startingTasks = [:]
        listTasks.values.forEach { $0.cancel() }
        listTasks = [:]
    }

    /// Keeps a live query going: on a network error it waits and
    /// subscribes again; a refused token stops everything.
    private func follow<T: Sendable>(_ stream: @autoclosure @escaping () -> AsyncThrowingStream<T, Error>,
                                     _ apply: @escaping (AppModel, T) -> Void) -> Task<Void, Never> {
        Task { [weak self] in
            var delay: Duration = .seconds(1)
            while !Task.isCancelled {
                do {
                    for try await value in stream() {
                        guard !Task.isCancelled, let self else { return }
                        apply(self, value)
                        delay = .seconds(1)
                    }
                    return
                } catch TransportError.unauthorized(let message) {
                    self?.cancelProbe()
                    self?.watchdog.authRejected()
                    self?.authProblem = message
                    return
                } catch {
                    self?.lastError = error.localizedDescription
                    try? await Task.sleep(for: delay)
                    delay = min(delay * 2, .seconds(30))
                }
            }
        }
    }

    // MARK: Push

    func didRegister(apnsToken token: Data) {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        apnsToken = hex
        register(hex)
    }

    private func register(_ hex: String) {
        guard let backend, !isFake else { return }
        // A development-signed build (every install-phone.sh build) talks to
        // APNs' sandbox; an App Store build would say production.
        let environment = Bundle.main.object(forInfoDictionaryKey: "ThreadbearAPSEnvironment") as? String == "production"
            ? "production" : "sandbox"
        Task {
            // The relay key goes to a backend that takes it (API 4); an older
            // one would refuse the extra argument.
            if apiVersion == nil, let identity = try? await backend.me() { apiVersion = identity.apiVersion ?? 0 }
            let pushKey = (apiVersion ?? 0) >= BackendCompatibility.pushKeyAPIVersion ? PushKeyStore.loadOrCreate()?.base64EncodedString() : nil
            do { try await backend.registerDevice(apnsToken: hex, environment: environment, pushKey: pushKey) } catch {
                self.lastError = "Couldn't turn on notifications: \(error.localizedDescription)"
                return
            }
            // A backend before API 3 has no setting; it notifies every time.
            try? await backend.setNotifications(apnsToken: hex, notify: self.notifyMode)
        }
    }

    /// A reply button with this phone's press on top (`commands`), kept once
    /// done: a row outside the live tail may never catch up.
    func pressLook(_ button: MessageButton, in threadId: String) -> ReplyButtons.Look {
        ReplyButtons.look(button, pending: commands[.press(threadId: threadId, buttonId: button.id)])
    }

    /// A tap on a reply button: presses it once (a second tap while it's
    /// on its way does nothing), or once pressed, opens the thread it
    /// started or messaged if this phone has a row for it.
    func tap(_ button: MessageButton, in threadId: String, pushThread: @MainActor (String) -> Void) {
        switch pressLook(button, in: threadId) {
        case .pressing:
            return
        case let .pressed(id):
            guard let id else { return }
            if (inbox + hibernating + den).contains(where: { $0.threadId == id }) { pushThread(id) } else { report(TransportError.server("That thread isn't on this phone yet.")) }
            return
        case .ready, .failed:
            break
        }
        // Kept once done, for the thread it opens.
        commands.start(.press(threadId: threadId, buttonId: button.id), settle: nil,
                       send: { try await $0.press(threadId: threadId, buttonId: button.id) })
    }

    /// Whether Stop is on its way: a spinner that takes no more taps until the
    /// thread's row says the turn is over (`stopped(_:)`, from the thread
    /// view), the runner refuses (saying why), or the Mac hasn't picked it up
    /// in time (saying so, and Stop can be tapped again).
    func isStopping(_ threadId: String) -> Bool { commands[.stop(threadId)].locked }

    /// Stop on a running thread (backend API 69).
    func stop(threadId: String) {
        // Ten seconds after it's done at most, in case the thread's page has gone.
        commands.start(.stop(threadId), settle: .seconds(10), send: { try await $0.interrupt(threadId: threadId) }) { [weak self] state in
            self?.said(state, failing: "That Mac couldn't stop it.")
        }
    }

    /// The thread's turn is over: its Stop is done.
    func stopped(_ threadId: String) {
        // However far Stop got (the turn may end before its command says
        // done): a refusal stays, to be said.
        if !commands[.stop(threadId)].isFailed { commands.forget(.stop(threadId)) }
    }

    /// A thread's title as shown here: one just typed on this phone until
    /// Convex has it, else the thread's own.
    func title(of thread: PhoneThread) -> String {
        let title = shown(thread).title
        return title.isEmpty ? "Untitled" : title
    }

    /// Renames a thread, showing the new title straight away (`shown`). The
    /// runner applies it as the Mac's rename does; a refusal puts the old one
    /// back with the error. A second rename replaces one still on its way.
    func rename(_ threadId: String, to title: String) {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard backend != nil, !title.isEmpty else { return }
        commands.forget(.rename(threadId))
        commands.start(.rename(threadId), value: title, send: { try await $0.update(threadId: threadId, change: .rename(title)) }) { [weak self] state in
            self?.said(state, failing: "The runner couldn't rename that thread.")
        }
    }

    func clearError() { lastError = nil }

    func report(_ error: Error) {
        if case let TransportError.unauthorized(message) = error { authProblem = message } else {
            lastError = error.localizedDescription
        }
    }
}

/// The pairing, in the Keychain (the token) and UserDefaults (the URL).
/// Keyed by deployment so another setup flow can't overwrite it.
enum PairingStore {
    private static let urlKey = "pairing.deploymentURL"
    private static let service = "com.mikecann.threadbear.token"

    static func load() -> Pairing? {
        guard let raw = UserDefaults.standard.string(forKey: urlKey), let url = URL(string: raw),
              let token = Keychain.read(service: service, account: Pairing.serverName(url)) else { return nil }
        return Pairing(deploymentURL: url, token: token)
    }

    static func save(_ pairing: Pairing) {
        let account = Pairing.serverName(pairing.deploymentURL)
        Keychain.write(pairing.token, service: service, account: account)
        UserDefaults.standard.set(pairing.deploymentURL.absoluteString, forKey: urlKey)
    }

    static func clear() {
        if let pairing = load() {
            Keychain.delete(service: service, account: Pairing.serverName(pairing.deploymentURL))
        }
        UserDefaults.standard.removeObject(forKey: urlKey)
    }
}

enum Keychain {
    static func read(service: String, account: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
            kSecAttrAccount as String: account, kSecReturnData as String: true,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func write(_ value: String, service: String, account: String) {
        delete(service: service, account: account)
        let item: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
            kSecAttrAccount as String: account, kSecValueData as String: Data(value.utf8),
            // Readable after the first unlock, so a notification tap on a
            // locked-then-unlocked phone finds it.
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        SecItemAdd(item as CFDictionary, nil)
    }

    static func delete(service: String, account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }
}

/// A new thread on its way (AppModel.starting): what was asked, until the
/// runner has made it, or why it couldn't.
struct StartingThread: Identifiable {
    /// Stable local id for text, command id for media.
    let id: String
    /// What went to the runner, photos as "Picture 1" chips' text.
    let message: String
    /// The sheet as it was, for trying again if it fails.
    let draft: NewThreadDraft
    let startedAt: Date
    var failed: String?
    var textStart: TextStart?

    var onPhone: Bool {
        switch textStart?.delivery {
        case .local, .submitting: true
        default: false
        }
    }
}

extension StartingThread {
    init(_ start: TextStart) {
        let settings = start.settings
        let draft = NewThreadDraft(text: start.message, photos: [], runnerId: start.runnerId,
                                   poolId: settings.poolId, accountId: settings.accountId,
                                   provider: settings.provider, modelId: settings.model, effort: settings.effort)
        self.init(id: start.id, message: start.message, draft: draft, startedAt: start.startedAt, textStart: start)
        if case let .failed(note) = start.delivery { failed = note }
    }
}

/// What the new thread sheet had in it when Start was tapped.
struct NewThreadDraft {
    var text: String
    var photos: [PickedPhoto]
    /// Nil when the backend picks (only one runner).
    var runnerId: String?
    var poolId: String?
    var accountId: String?
    var provider: String?
    var modelId: String?
    var effort: String?

    var settings: NewThreadSettings {
        NewThreadSettings(poolId: poolId, accountId: accountId, provider: provider, model: modelId, effort: effort)
    }
}
