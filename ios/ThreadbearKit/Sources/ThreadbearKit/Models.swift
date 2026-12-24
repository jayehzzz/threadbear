import Foundation

// The rows `convex/phone.ts` returns. Field names follow the runner's
// ThreadSummary (runner/src/protocol.ts) so the two read the same; the
// runner mirrors only what the phone shows (docs/convex-backend.md).

public enum ThreadStatus: String, Codable, Sendable {
    case idle, starting, running, waiting, error, stopped
    /// A status a newer runner sends that this build doesn't know.
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = ThreadStatus(rawValue: raw) ?? .unknown
    }
}

public enum ApprovalOption: String, Codable, Sendable, Hashable {
    case allow, allowAlways, deny
}

public struct Question: Codable, Sendable, Hashable {
    public struct Option: Codable, Sendable, Hashable {
        public var label: String
        public var description: String?
        public init(label: String, description: String? = nil) {
            self.label = label
            self.description = description
        }
    }

    public var question: String
    public var header: String?
    public var multiSelect: Bool
    public var options: [Option]

    public init(question: String, header: String? = nil, multiSelect: Bool = false, options: [Option]) {
        self.question = question
        self.header = header
        self.multiSelect = multiSelect
        self.options = options
    }
}

/// What a thread is stuck on: a tool wanting permission, the agent's
/// questions, or a secret it asked for (backend API 35).
public enum PendingApproval: Codable, Sendable, Hashable {
    /// planSeq: on Claude's ExitPlanMode card, the seq of the plan row it
    /// waits on (backend API 72), so the plan shown is that one.
    /// reason: what made it ask, in a sentence (backend API 113: Auto's
    /// safety check, a rule, a hook).
    case approval(id: String, name: String, title: String, options: [ApprovalOption], inputSummary: String?, planSeq: Int? = nil, reason: String? = nil)
    case question(id: String, questions: [Question])
    /// `ask_secret` (docs/protocol/threads.md, "Secrets"): `key` is the runner's
    /// X25519 public key (raw, base64), which the phone seals the value to.
    case secret(id: String, label: String, reason: String, placeholder: String?, key: String)
    /// A kind this build doesn't know: the thread waits, and the card says
    /// to answer it on the Mac rather than guessing at buttons.
    case other(id: String, kind: String)

    public var id: String {
        switch self {
        case let .approval(id, _, _, _, _, _, _), let .question(id, _), let .secret(id, _, _, _, _), let .other(id, _): id
        }
    }

    private enum Keys: String, CodingKey { case approvalId, kind, name, title, options, inputSummary, planSeq, questions, label, reason, placeholder, key }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        let id = try c.decode(String.self, forKey: .approvalId)
        switch try c.decodeIfPresent(String.self, forKey: .kind) {
        case "question":
            self = .question(id: id, questions: try c.decode([Question].self, forKey: .questions))
        case "secret":
            // Missing a key, it can't be sealed to: the Mac has to answer it.
            guard let key = try c.decodeIfPresent(String.self, forKey: .key) else {
                self = .other(id: id, kind: "secret")
                return
            }
            self = .secret(
                id: id,
                label: try c.decodeIfPresent(String.self, forKey: .label) ?? "A secret",
                reason: try c.decodeIfPresent(String.self, forKey: .reason) ?? "",
                placeholder: try c.decodeIfPresent(String.self, forKey: .placeholder),
                key: key)
        case nil, "approval":
            // Options this build doesn't know are dropped rather than
            // failing the whole inbox.
            let raw = try c.decodeIfPresent([String].self, forKey: .options) ?? ["allow", "deny"]
            // Decode these separately to keep Xcode 26's type checker within its budget.
            let planSeq: Double? = try? c.decodeIfPresent(Double.self, forKey: .planSeq)
            let reason: String? = try? c.decodeIfPresent(String.self, forKey: .reason)
            let nonemptyReason = reason.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
            self = .approval(
                id: id,
                name: try c.decodeIfPresent(String.self, forKey: .name) ?? "",
                title: try c.decodeIfPresent(String.self, forKey: .title) ?? "Permission",
                options: raw.compactMap(ApprovalOption.init(rawValue:)),
                inputSummary: try c.decodeIfPresent(String.self, forKey: .inputSummary),
                // Convex numbers are float64; one that isn't a whole seq pairs with nothing.
                planSeq: planSeq?.wholeCount(),
                reason: nonemptyReason
            )
        case let kind?:
            self = .other(id: id, kind: kind)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case let .approval(id, name, title, options, inputSummary, planSeq, reason):
            try c.encode(id, forKey: .approvalId)
            try c.encode("approval", forKey: .kind)
            try c.encode(name, forKey: .name)
            try c.encode(title, forKey: .title)
            try c.encode(options, forKey: .options)
            try c.encodeIfPresent(inputSummary, forKey: .inputSummary)
            try c.encodeIfPresent(planSeq, forKey: .planSeq)
            try c.encodeIfPresent(reason, forKey: .reason)
        case let .question(id, questions):
            try c.encode(id, forKey: .approvalId)
            try c.encode("question", forKey: .kind)
            try c.encode(questions, forKey: .questions)
        case let .secret(id, label, reason, placeholder, key):
            try c.encode(id, forKey: .approvalId)
            try c.encode("secret", forKey: .kind)
            try c.encode(label, forKey: .label)
            try c.encode(reason, forKey: .reason)
            try c.encodeIfPresent(placeholder, forKey: .placeholder)
            try c.encode(key, forKey: .key)
        case let .other(id, kind):
            try c.encode(id, forKey: .approvalId)
            try c.encode(kind, forKey: .kind)
        }
    }
}

public struct ProjectRef: Codable, Sendable, Hashable {
    public var id: String
    public var title: String
    public init(id: String, title: String) {
        self.id = id
        self.title = title
    }
}

/// A project's icon as the Mac shows it (docs/protocol/projects.md, "Icons"): its
/// picture, here a URL into the backend's file storage (backend API 5),
/// else an SF Symbol. Neither: the title's first letter.
public struct PhoneProjectIcon: Codable, Sendable, Hashable {
    public var symbol: String?
    public var url: URL?
    /// "mike", "agent" or "librarian": who chose it.
    public var by: String?

    public init(symbol: String? = nil, url: URL? = nil, by: String? = nil) {
        self.symbol = symbol
        self.url = url
        self.by = by
    }

    private enum Keys: String, CodingKey { case symbol, url, by }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        symbol = (try? c.decodeIfPresent(String.self, forKey: .symbol)).flatMap { $0 }.flatMap { $0.isEmpty ? nil : $0 }
        // A URL that doesn't parse is no picture, not a broken row.
        url = (try? c.decodeIfPresent(String.self, forKey: .url)).flatMap { $0 }.flatMap(URL.init(string:)).flatMap { $0.scheme == nil ? nil : $0 }
        by = (try? c.decodeIfPresent(String.self, forKey: .by)).flatMap { $0 }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encodeIfPresent(symbol, forKey: .symbol)
        try c.encodeIfPresent(url?.absoluteString, forKey: .url)
        try c.encodeIfPresent(by, forKey: .by)
    }
}

/// A row of phone:projects: what a thread's ProjectRef points at, as far as
/// the rows need (the icon, the title). The rest of the runner's Project is
/// in the row too but not read yet.
public struct PhoneProject: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var runnerId: String?
    public var title: String
    public var archived: Bool?
    public var icon: PhoneProjectIcon?

    public init(id: String, runnerId: String? = nil, title: String, archived: Bool? = nil, icon: PhoneProjectIcon? = nil) {
        self.id = id
        self.runnerId = runnerId
        self.title = title
        self.archived = archived
        self.icon = icon
    }

    private enum Keys: String, CodingKey { case id, runnerId, title, archived, icon }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.decode(String.self, forKey: .id)
        runnerId = (try? c.decodeIfPresent(String.self, forKey: .runnerId)).flatMap { $0 }
        title = (try? c.decodeIfPresent(String.self, forKey: .title)).flatMap { $0 } ?? ""
        archived = (try? c.decodeIfPresent(Bool.self, forKey: .archived)).flatMap { $0 }
        icon = (try? c.decodeIfPresent(PhoneProjectIcon.self, forKey: .icon)).flatMap { $0 }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(id, forKey: .id)
        try c.encodeIfPresent(runnerId, forKey: .runnerId)
        try c.encode(title, forKey: .title)
        try c.encodeIfPresent(archived, forKey: .archived)
        try c.encodeIfPresent(icon, forKey: .icon)
    }
}

/// "C" for "Convex docs", "7" for "7 day plan", "?" for a title with
/// neither (all emoji, or empty). The Mac's ProjectMark.letter.
public enum ProjectMark {
    public static func letter(_ title: String) -> String {
        guard let first = title.first(where: { $0.isLetter || $0.isNumber }) else { return "?" }
        return String(first).uppercased()
    }
}

/// When a hibernating thread came back by itself, and when it went away.
public struct Woke: Codable, Sendable, Hashable {
    @FlexibleDate public var at: Date
    @OptionalFlexibleDate public var since: Date?

    public init(at: Date, since: Date? = nil) {
        self._at = FlexibleDate(wrappedValue: at)
        self._since = OptionalFlexibleDate(wrappedValue: since)
    }
}

public struct PhoneThread: Codable, Sendable, Hashable, Identifiable {
    public var id: String { threadId }
    public var threadId: String
    public var runnerId: String
    public var title: String
    public var cwd: String
    public var accountId: String
    public var provider: String
    public var poolId: String?
    public var model: String?
    public var modelInUse: String?
    public var effort: String?
    public var effortInUse: String?
    public var status: ThreadStatus
    public var needsYou: Bool
    public var unread: Bool
    public var preview: String
    @FlexibleDate public var lastActivityAt: Date
    /// When the turn under way started (backend API 170).
    @OptionalFlexibleDate public var turnStartedAt: Date?
    @OptionalFlexibleDate public var snoozedUntil: Date?
    public var snoozedUntilRestart: Bool?
    /// What it waits for while hibernating, when that's more than a time
    /// ("\"Convex I/O\" finishes", "the runner updates"; backend API 49). Nil
    /// for a plain time and from an older runner.
    public var wakeNote: String?
    /// Back from hibernating by itself and not opened yet: the row says
    /// "Woke up", as the Mac's does.
    public var woke: Woke?
    /// Who started it, when Mike didn't: the row's second line says so.
    public var startedBy: StartedBy?
    /// What Mike last said to it, one line (backend API 31): the row's
    /// "You: ...". Nil until he's sent one, and from an older runner.
    public var asked: String?
    /// The librarian's search words, space-separated (backend API 74): the
    /// search matches them too. Nil until it has given some, and from an
    /// older runner.
    public var keywords: String?
    @OptionalFlexibleDate public var archivedAt: Date?
    /// Mike starred it: the Starred section at the top (backend API 27).
    @OptionalFlexibleDate public var starredAt: Date?
    @OptionalCoordinatorProject public var coordinatorProjectId: String?
    public var costUsd: Double?
    public var projects: [ProjectRef]?
    /// The working line ("Running npm test"), while a turn or background
    /// work is going.
    public var working: String?
    public var pendingApproval: PendingApproval?
    /// The seq of the thread's first text message, so the phone knows
    /// whether there's anything older than what it has to load. A Convex
    /// number, so a Double on the wire.
    public var earliestSeq: Double?
    /// The open card of asks from the agent's end_turn (backend API 14):
    /// what Mike has to do, shown under the reply with its options.
    public var asks: [PhoneAsk]?
    /// Which turn the card came with (a Convex number).
    public var asksSeq: Double?
    /// A finished turn's suggested follow-ups (end_turn's `next`), for the
    /// done card.
    public var next: [String]?
    /// "one" when `next` items are mutually exclusive directions (backend API 103).
    public var nextPick: String?
    /// Index into `next` of the agent's recommendation when `nextPick` is "one" (a Convex number).
    public var nextSuggested: Double?
    /// Validated integer index for `nextSuggested` when `nextPick == "one"`.
    public var nextSuggestedIndex: Int? {
        guard nextPick == "one", let next, next.count > 1,
              let idx = nextSuggested.flatMap({ $0.wholeCount() }),
              next.indices.contains(idx) else { return nil }
        return idx
    }
    /// What the runner found still open on a thread whose last turn needs
    /// nothing (docs/protocol/threads.md, "Loose ends"; backend API 73), for the
    /// done card's "Still open" list. Nil when it hasn't checked, and from
    /// an older runner; empty when nothing's left.
    public var looseEnds: [PhoneLooseEnd]?
    /// The done card's Tasks strip (backend API 145), from a runner with
    /// Tasks on: nil from any other.
    public var doneTasks: PhoneDoneTasks?
    /// Another lab's review of the last turn's change (backend API 76),
    /// drawn over that turn's reply, and the turn it's from (`cardTurn`, as
    /// message rows name turns). Both nil from an older runner or backend.
    public var review: PhoneLabReview?
    public var cardTurn: String?
    /// What the last completed turn said it needs from Mike, "you" or
    /// "nothing" (backend API 15). Absent: it said neither.
    public var needs: String?
    /// Design reviews waiting on Mike (backend API 15), a Convex number.
    public var pendingReviews: Double?
    /// Every login it could use is out of room until then (backend API 15).
    public var waitingForRoom: PhoneWaitingForRoom?
    /// Its last turn couldn't reach the API (the internet went); it carries
    /// on by itself once the runner can (backend API 34).
    public var waitingForNetwork: PhoneWaitingForNetwork?
    /// A running council's stage bar (backend API 157), gone once it ends.
    public var council: PhoneCouncil?
    /// The thread's patch link buttons (backend API 28): pages the phone
    /// opens itself, as the Mac's url chips do there.
    public var links: [PhoneLink]?
    /// Whether it's shared by link, and the link's slug (backend API 7).
    /// Nil when it's never been shared.
    public var share: ThreadShare?
    /// What it's waiting on, as the runner works it out (`WaitState`; read
    /// it through `wait`). Nil from a runner before 23 Nov 2026; a value
    /// this build doesn't know is drawn as done.
    public var waitState: String?

    public init(
        threadId: String, runnerId: String = "mac", title: String, cwd: String = "~/ThreadbearThreads",
        accountId: String = "claude-main", provider: String = "claude", poolId: String? = nil,
        model: String? = nil, modelInUse: String? = nil, effort: String? = nil, effortInUse: String? = nil,
        status: ThreadStatus = .idle, needsYou: Bool = false, unread: Bool = false, preview: String = "",
        lastActivityAt: Date, snoozedUntil: Date? = nil, snoozedUntilRestart: Bool? = nil, woke: Woke? = nil, archivedAt: Date? = nil, starredAt: Date? = nil,
        costUsd: Double? = nil, projects: [ProjectRef]? = nil, working: String? = nil,
        pendingApproval: PendingApproval? = nil, earliestSeq: Double? = nil,
        asks: [PhoneAsk]? = nil, asksSeq: Double? = nil, next: [String]? = nil,
        nextPick: String? = nil, nextSuggested: Double? = nil,
        needs: String? = nil, pendingReviews: Double? = nil, waitingForRoom: PhoneWaitingForRoom? = nil,
        links: [PhoneLink]? = nil, asked: String? = nil, looseEnds: [PhoneLooseEnd]? = nil, doneTasks: PhoneDoneTasks? = nil, waitState: String? = nil, coordinatorProjectId: String? = nil, turnStartedAt: Date? = nil
    ) {
        self._turnStartedAt = OptionalFlexibleDate(wrappedValue: turnStartedAt)
        self._coordinatorProjectId = OptionalCoordinatorProject(wrappedValue: coordinatorProjectId)
        self.doneTasks = doneTasks
        self.waitState = waitState
        self.looseEnds = looseEnds
        self.asked = asked
        self.threadId = threadId
        self.runnerId = runnerId
        self.title = title
        self.cwd = cwd
        self.accountId = accountId
        self.provider = provider
        self.poolId = poolId
        self.model = model
        self.modelInUse = modelInUse
        self.effort = effort
        self.effortInUse = effortInUse
        self.status = status
        self.needsYou = needsYou
        self.unread = unread
        self.preview = preview
        self._lastActivityAt = FlexibleDate(wrappedValue: lastActivityAt)
        self._snoozedUntil = OptionalFlexibleDate(wrappedValue: snoozedUntil)
        self.snoozedUntilRestart = snoozedUntilRestart
        self.woke = woke
        self._archivedAt = OptionalFlexibleDate(wrappedValue: archivedAt)
        self._starredAt = OptionalFlexibleDate(wrappedValue: starredAt)
        self.costUsd = costUsd
        self.projects = projects
        self.working = working
        self.pendingApproval = pendingApproval
        self.earliestSeq = earliestSeq
        self.asks = asks
        self.asksSeq = asksSeq
        self.next = next
        self.nextPick = nextPick
        self.nextSuggested = nextSuggested
        self.needs = needs
        self.pendingReviews = pendingReviews
        self.waitingForRoom = waitingForRoom
        self.links = links
    }

    public var isBusy: Bool { status == .running || status == .starting }

    /// When the turn under way started, as its runner says: what its row and
    /// its "Bear with me" line both count from. Nil from a runner that
    /// doesn't say, or for a time that can't be right (as Turns.liveStart).
    public func turnStart(now: Date = .now) -> Date? {
        guard let start = turnStartedAt, start <= now, start >= now.addingTimeInterval(-7 * 24 * 3600) else { return nil }
        return start
    }

    /// What a working row's timer counts from. The last activity, which a
    /// message sent into the turn moves, only when there's no start.
    public func workingSince(now: Date = .now) -> Date { turnStart(now: now) ?? lastActivityAt }

    /// A design review is waiting on Mike and the thread has finished
    /// working, as the Mac's ThreadSummary.reviewWaiting.
    public var reviewWaiting: Bool { (pendingReviews ?? 0) > 0 && !isBusy && working == nil }

    /// The last turn ended asking Mike for something and he hasn't done it
    /// all yet, as the Mac's ThreadSummary.waitingOnMike: read or not, and
    /// whatever job it left running. The Mac also waits for sub-agents to
    /// finish; here the runner does that by leaving `needs` out until then
    /// (toThreadDoc), as `working` can't tell a sub-agent from a job.
    public var waitingOnMike: Bool {
        guard needs == "you", !isBusy else { return false }
        let asks = asks ?? []
        return asks.isEmpty || asks.contains { $0.ticked != true }
    }

    /// Whether there are older text messages on the Mac than `oldestSeq`,
    /// the oldest the phone has. False when the runner doesn't say.
    public func hasEarlier(than oldestSeq: Int?) -> Bool {
        guard let earliestSeq, let oldestSeq else { return false }
        return Double(oldestSeq) > earliestSeq
    }

    /// The last folder name, for a thread in no project: "misc".
    public var folderName: String {
        let trimmed = cwd.hasSuffix("/") ? String(cwd.dropLast()) : cwd
        return trimmed.split(separator: "/").last.map(String.init) ?? cwd
    }

    /// Line 2 of a row: the projects, comma-joined, or the folder, as on
    /// the Mac sidebar.
    public var placeText: String {
        if let projects, !projects.isEmpty { return projects.map(\.title).joined(separator: ", ") }
        return folderName
    }

    /// Who started a thread Mike didn't, and why, for VoiceOver on the
    /// symbol before its place (the Mac has it as the symbol's tooltip).
    /// Line 2 used to spell this out; since 4 Nov every row names its place
    /// and only the symbol marks a tool or agent's thread. Nil for his own.
    public var bylineText: String? {
        guard let startedBy else { return nil }
        let who = "Started by " + startedBy.label
        guard let why = startedBy.why, !why.isEmpty else { return who }
        return who + " (" + why + ")"
    }
}

/// The done card's Tasks strip (docs/protocol/task-workspace.md, "On the
/// phone and the website"): the user's tasks an agent finished in the
/// thread, which close when he archives it unless unticked (`on`). An older
/// runner's `offers` (retired 18 Dec 2026) are read past.
public struct PhoneDoneTasks: Codable, Sendable, Hashable {
    public struct Close: Codable, Sendable, Hashable {
        public var taskId: String
        public var number: Int
        public var title: String
        public var on: Bool

        public init(taskId: String, number: Int, title: String, on: Bool) {
            self.taskId = taskId
            self.number = number
            self.title = title
            self.on = on
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            taskId = try c.decode(String.self, forKey: .taskId)
            number = (try? c.decode(Double.self, forKey: .number))?.wholeCount() ?? 0
            title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
            on = (try? c.decodeIfPresent(Bool.self, forKey: .on)) ?? true
        }
    }

    public var closes: [Close]

    public init(closes: [Close] = []) {
        self.closes = closes
    }

    /// Lenient, so one odd entry can't lose the whole thread row.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        closes = (try? c.decodeIfPresent(LossyList<Close>.self, forKey: .closes))?.elements ?? []
    }
}

/// One of the done card's loose ends, as the Mac's LooseEnd: a branch not
/// on main, files not committed or pushed, a thread it started that's still
/// going, a booked check-in, or the agent's own word. A kind this phone
/// doesn't know shows as its text.
public struct PhoneLooseEnd: Codable, Sendable, Hashable {
    public var kind: String
    public var text: String
    /// The thread it's about (kind thread): its line opens it.
    public var threadId: String?
    /// When a booked check-in runs (kind scheduled), ISO.
    public var at: String?

    public init(kind: String, text: String, threadId: String? = nil, at: String? = nil) {
        self.kind = kind
        self.text = text
        self.threadId = threadId
        self.at = at
    }

    /// Lenient, so one odd entry can't lose the whole thread row.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? ""
        text = (try? c.decodeIfPresent(String.self, forKey: .text)) ?? ""
        threadId = (try? c.decodeIfPresent(String.self, forKey: .threadId)) ?? nil
        at = (try? c.decodeIfPresent(String.self, forKey: .at)) ?? nil
    }

    /// A booked check-in: it doesn't stop an archive, as the thread comes
    /// back by itself when it runs.
    public var isBooked: Bool { kind == "scheduled" }
}

/// Who started a thread, when Mike didn't (the Mac's ThreadStartedBy).
/// A patch's link button (an action with a url), as the runner sends it:
/// the phone opens the page itself.
public struct PhoneLink: Codable, Sendable, Hashable {
    public var title: String
    public var url: String
    /// An SF Symbol, from the patch; nil for the default.
    public var icon: String?

    public init(title: String, url: String, icon: String? = nil) {
        self.title = title
        self.url = url
        self.icon = icon
    }

    /// The page, only if it's http or https: never a file or another app.
    public var page: URL? {
        guard let page = URL(string: url), let scheme = page.scheme?.lowercased(),
              scheme == "http" || scheme == "https", page.host?.isEmpty == false else { return nil }
        return page
    }
}

public struct StartedBy: Codable, Sendable, Hashable {
    public var kind: String
    public var label: String
    public var icon: String?
    public var why: String?

    public init(kind: String, label: String, icon: String? = nil, why: String? = nil) {
        self.kind = kind
        self.label = label
        self.icon = icon
        self.why = why
    }

    /// The SF Symbol for its row, as the Mac's.
    public var symbol: String {
        switch kind {
        case "schedule": "clock"
        case "thread": "pawprint"
        case "librarian": "books.vertical"
        case "runner": "bell"
        default: icon.flatMap { $0.isEmpty ? nil : $0 } ?? "wrench.and.screwdriver"
        }
    }
}

/// When a thread waiting for a login with room can go on.
public struct PhoneWaitingForNetwork: Codable, Sendable, Hashable {
    /// When the line first went (ISO).
    public var since: String

    public init(since: String) {
        self.since = since
    }
}

public struct PhoneWaitingForRoom: Codable, Sendable, Hashable {
    public var until: String
    public var accountId: String?

    public init(until: String, accountId: String? = nil) {
        self.until = until
        self.accountId = accountId
    }
}

/// A row of phone:schedules or phone:wakes: a message the runner sends by
/// itself, once or on a cron. The phone reads only what the inbox's
/// Hibernating section needs, and from phone:wakes (backend API 45) only the
/// id, threadId and nextRunAt.
public struct PhoneSchedule: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var runnerId: String?
    public var title: String
    /// "Every weekday at 9:00", "Tomorrow at 10:00": the runner's words.
    public var whenText: String
    /// The thread it messages. Absent: it starts a new thread each time.
    public var threadId: String?
    public var paused: Bool
    @OptionalFlexibleDate public var nextRunAt: Date?
    @OptionalFlexibleDate public var finishedAt: Date?

    public init(id: String, runnerId: String? = nil, title: String = "", whenText: String = "", threadId: String? = nil,
                paused: Bool = false, nextRunAt: Date? = nil, finishedAt: Date? = nil) {
        self.id = id
        self.runnerId = runnerId
        self.title = title
        self.whenText = whenText
        self.threadId = threadId
        self.paused = paused
        self._nextRunAt = OptionalFlexibleDate(wrappedValue: nextRunAt)
        self._finishedAt = OptionalFlexibleDate(wrappedValue: finishedAt)
    }

    private enum Keys: String, CodingKey { case id, runnerId, title, whenText, threadId, paused, nextRunAt, finishedAt }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        id = try c.decode(String.self, forKey: .id)
        runnerId = (try? c.decodeIfPresent(String.self, forKey: .runnerId)).flatMap { $0 }
        title = (try? c.decodeIfPresent(String.self, forKey: .title)).flatMap { $0 } ?? ""
        whenText = (try? c.decodeIfPresent(String.self, forKey: .whenText)).flatMap { $0 } ?? ""
        threadId = (try? c.decodeIfPresent(String.self, forKey: .threadId)).flatMap { $0 }
        paused = (try? c.decodeIfPresent(Bool.self, forKey: .paused)).flatMap { $0 } ?? false
        _nextRunAt = try c.decode(OptionalFlexibleDate.self, forKey: .nextRunAt)
        _finishedAt = try c.decode(OptionalFlexibleDate.self, forKey: .finishedAt)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(id, forKey: .id)
        try c.encodeIfPresent(runnerId, forKey: .runnerId)
        try c.encode(title, forKey: .title)
        try c.encode(whenText, forKey: .whenText)
        try c.encodeIfPresent(threadId, forKey: .threadId)
        try c.encode(paused, forKey: .paused)
        try c.encode(_nextRunAt, forKey: .nextRunAt)
        try c.encode(_finishedAt, forKey: .finishedAt)
    }

    /// Still going to run by itself, as the Mac's Schedule.isActive.
    public var isActive: Bool { !paused && finishedAt == nil }
}

public struct PhoneMessage: Codable, Sendable, Hashable, Identifiable {
    /// `tool` is one line for a tool call (backend API 2, phone:messages).
    /// `note` is the line a thread writes when its login runs out and it
    /// moves to another or waits for room (backend API 79, asked for with
    /// `notes`): a quiet line of its own, never part of a turn's work.
    public enum Role: String, Codable, Sendable { case user, assistant, tool, note }

    public var id: Int { seq }
    public var seq: Int
    public var role: Role
    public var text: String
    /// Where a user message came from: "phone", "schedule", "runner", or
    /// absent for the Mac.
    public var origin: String?
    /// For a tool line: the protocol's ToolKind ("command", "read", "edit"...).
    public var toolKind: String?
    /// The turn's summary bullets from end_turn, its reply (backend API 14).
    public var summary: Bool
    /// A Plan first plan in full (backend API 72): drawn as a plan card that
    /// opens the whole plan, never folded into the turn's working.
    public var plan: Bool
    /// What became of that plan: "go" or "revise" (backend API 76), absent
    /// while it waits.
    public var planDecision: String?
    /// Which turn it's from (backend API 26), as a turn the CLI started by
    /// itself has no message to mark where it starts. Absent on older rows.
    public var turn: String?
    /// On the first row of a turn the agent started by itself: the
    /// sub-agents and jobs whose finishing woke it (backend API 33).
    public var wokeBy: [WokeTask]?
    /// The reply buttons its text links as `[title](button:<id>)`, as they
    /// are now (backend API 59, ReplyButtons.swift).
    public var buttons: [MessageButton]?
    /// The open card's asks a message of his answered, each its question
    /// and the pick (backend API 89), which its text starts with: drawn as
    /// the Mac does, the question small over the answer.
    public var answers: [AskAnswer]?
    /// Why the runner sent its own message (origin "runner"), in a few
    /// words: "Codex answered" (backend API 98). A turn it started gets
    /// the divider "5 min later · Codex answered", as the Mac draws it.
    public var wakeReason: String?
    /// On a `note` row: what its pill says, worked out by the runner
    /// (NotePill, backend API 149). Absent from an older runner or backend,
    /// when the phone reads the sentence itself.
    public var noteCard: NoteCard?
    /// On a `note` row: the thread its follow-up was started in (backend
    /// API 167), which its pill opens.
    public var startedThreadId: String?
    /// The email or message that woke the thread, on the runner's own message
    /// or note about it (backend API 174): drawn as its sender's (WokenBy).
    public var reply: MailReply?
    @FlexibleDate public var at: Date

    public init(seq: Int, role: Role, text: String, origin: String? = nil, toolKind: String? = nil, summary: Bool = false, plan: Bool = false, planDecision: String? = nil, turn: String? = nil, wokeBy: [WokeTask]? = nil, buttons: [MessageButton]? = nil, answers: [AskAnswer]? = nil, wakeReason: String? = nil, noteCard: NoteCard? = nil, startedThreadId: String? = nil, reply: MailReply? = nil, at: Date) {
        self.seq = seq
        self.role = role
        self.text = text
        self.origin = origin
        self.toolKind = toolKind
        self.summary = summary
        self.plan = plan
        self.planDecision = planDecision
        self.turn = turn
        self.wokeBy = wokeBy
        self.buttons = buttons
        self.answers = answers
        self.wakeReason = wakeReason
        self.noteCard = noteCard
        self.startedThreadId = startedThreadId
        self.reply = reply
        self._at = FlexibleDate(wrappedValue: at)
    }

    private enum Keys: String, CodingKey { case seq, role, text, origin, toolKind, summary, plan, planDecision, turn, wokeBy, buttons, answers, wakeReason, noteCard, startedThreadId, reply, at }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        // Convex numbers are float64, so seq comes back as 12.0.
        guard let seq = try c.decode(Double.self, forKey: .seq).wholeCount() else {
            throw DecodingError.dataCorruptedError(forKey: .seq, in: c, debugDescription: "Not a seq")
        }
        self.seq = seq
        role = try c.decode(Role.self, forKey: .role)
        text = try c.decode(String.self, forKey: .text)
        origin = try c.decodeIfPresent(String.self, forKey: .origin)
        toolKind = try c.decodeIfPresent(String.self, forKey: .toolKind)
        summary = (try? c.decodeIfPresent(Bool.self, forKey: .summary)).flatMap { $0 } ?? false
        plan = (try? c.decodeIfPresent(Bool.self, forKey: .plan)).flatMap { $0 } ?? false
        planDecision = (try? c.decodeIfPresent(String.self, forKey: .planDecision)).flatMap { $0 }
        turn = try? c.decodeIfPresent(String.self, forKey: .turn)
        wokeBy = (try? c.decodeIfPresent([WokeTask].self, forKey: .wokeBy)).flatMap { $0 }
        buttons = (try? c.decodeIfPresent([MessageButton].self, forKey: .buttons)).flatMap { $0 }
        answers = (try? c.decodeIfPresent([AskAnswer].self, forKey: .answers)).flatMap { $0 }
        wakeReason = (try? c.decodeIfPresent(String.self, forKey: .wakeReason)).flatMap { $0 }
        noteCard = (try? c.decodeIfPresent(NoteCard.self, forKey: .noteCard)).flatMap { $0 }
        startedThreadId = (try? c.decodeIfPresent(String.self, forKey: .startedThreadId)).flatMap { $0 }
        reply = (try? c.decodeIfPresent(MailReply.self, forKey: .reply)).flatMap { $0 }
        _at = try c.decode(FlexibleDate.self, forKey: .at)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(Double(seq), forKey: .seq)
        try c.encode(role, forKey: .role)
        try c.encode(text, forKey: .text)
        try c.encodeIfPresent(origin, forKey: .origin)
        try c.encodeIfPresent(toolKind, forKey: .toolKind)
        if summary { try c.encode(true, forKey: .summary) }
        if plan { try c.encode(true, forKey: .plan) }
        try c.encodeIfPresent(planDecision, forKey: .planDecision)
        try c.encodeIfPresent(turn, forKey: .turn)
        try c.encodeIfPresent(wokeBy, forKey: .wokeBy)
        try c.encodeIfPresent(buttons, forKey: .buttons)
        try c.encodeIfPresent(answers, forKey: .answers)
        try c.encodeIfPresent(wakeReason, forKey: .wakeReason)
        try c.encodeIfPresent(noteCard, forKey: .noteCard)
        try c.encodeIfPresent(startedThreadId, forKey: .startedThreadId)
        try c.encodeIfPresent(reply, forKey: .reply)
        try c.encode(_at, forKey: .at)
    }
}

/// When this phone is notified that a thread needs Mike (backend API 3).
/// `away` (the default) only while he isn't at the Mac: the Mac app is
/// closed, or the keyboard and mouse have been idle a couple of minutes.
public enum NotifyMode: String, CaseIterable, Sendable, Codable {
    case away, always, off

    public var label: String {
        switch self {
        case .away: "When I'm away from the Mac"
        case .always: "Always"
        case .off: "Never"
        }
    }
}

/// phone:messages: a thread's newest messages, oldest first, and whether
/// there are older ones.
public struct MessagePage: Codable, Sendable, Hashable {
    public var messages: [PhoneMessage]
    public var hasMore: Bool
    /// The thread's pictures in file storage, from the page's first row on
    /// (backend API 24 for the ones the phone shows).
    public var images: [MessageImage]
    public init(messages: [PhoneMessage], hasMore: Bool, images: [MessageImage] = []) {
        self.messages = messages
        self.hasMore = hasMore
        self.images = images
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        messages = try c.decode(LossyList<PhoneMessage>.self, forKey: .messages).elements
        hasMore = try c.decode(Bool.self, forKey: .hasMore)
        images = ((try? c.decodeIfPresent(LossyList<MessageImage>.self, forKey: .images)) ?? nil)?.elements ?? []
    }
}

/// A picture in file storage. `src` is the address the agent wrote in that
/// message; `pinned` is one it pinned. A row with neither is a shared
/// thread's attachment or tool picture, which the phone doesn't show.
public struct MessageImage: Codable, Sendable, Hashable, Identifiable {
    public var id: String { url }
    public var seq: Int
    public var src: String?
    public var pinned: Bool?
    public var url: String
    public var width: Int?
    public var height: Int?
    /// What it is (API 95): `text/html` for a live page, run in a sealed
    /// view rather than decoded (LivePageView.swift).
    public var mediaType: String?

    public init(seq: Int, src: String? = nil, pinned: Bool? = nil, url: String, width: Int? = nil, height: Int? = nil, mediaType: String? = nil) {
        self.seq = seq
        self.src = src
        self.pinned = pinned
        self.url = url
        self.width = width
        self.height = height
        self.mediaType = mediaType
    }

    /// A live page an agent showed in its reply.
    public var isPage: Bool { mediaType == "text/html" }
}

/// Where a thread's pictures go among its messages.
public struct ThreadPictures: Sendable, Hashable {
    public var images: [MessageImage]

    public init(_ images: [MessageImage] = []) { self.images = images }

    /// The picture for `src` in the message at `seq`. The same address in
    /// another message may be a different picture by now, so that message's
    /// own comes first; failing that, the latest with that address at or
    /// before it, then any.
    public func image(src: String, seq: Int?) -> MessageImage? {
        let matching = images.filter { $0.src == src }
        guard let seq else { return matching.last }
        return matching.first { $0.seq == seq } ?? matching.last { $0.seq <= seq } ?? matching.last
    }

    /// The photos and videos Mike sent with his message at `seq`, in their order,
    /// as the runner put them up (`src` picture:N and video:N, share-images.ts
    /// pastedImagesInEvent). Empty when they stayed on the Mac.
    public func pasted(seq: Int) -> [MessageImage] {
        images
            .compactMap { image -> (Int, Int, MessageImage)? in
                guard image.seq == seq else { return nil }
                if let n = Self.pictureNumber(image.src) { return (0, n, image) }
                if let n = Self.videoNumber(image.src) { return (1, n, image) }
                return nil
            }
            .sorted { ($0.0, $0.1) < ($1.0, $1.1) }
            .map(\.2)
            // Each is a download and a bitmap: one message's are held to the
            // same count as its Markdown pictures (Daybreak finding 130).
            .prefix(MarkdownBlock.maxPictures)
            .map { $0 }
    }

    /// His message's words for the bubble, with the runner's "[2 pictures]"
    /// line (sync.ts toMessageDoc) taken off once every picture it counts
    /// is here to show instead. While any of them is missing the line stays,
    /// so a photo kept on the Mac still says it was there.
    public func words(of text: String, seq: Int) -> String {
        guard let match = text.firstMatch(of: /(?:\n\n)?\[([1-9]\d{0,2}) pictures?\]$/),
              let count = Int(match.1) else { return text }
        let placed = Set(InlinePictures.pieces(text).compactMap { piece -> Int? in
            if case .picture(let n) = piece { n } else { nil }
        })
        let unplaced = pasted(seq: seq).filter {
            guard let n = Self.pictureNumber($0.src) else { return false }
            return !placed.contains(n)
        }
        guard unplaced.count >= count else { return text }
        return String(text[..<match.range.lowerBound])
    }

    static func pictureNumber(_ src: String?) -> Int? {
        guard let src, src.hasPrefix("picture:"), let n = Int(src.dropFirst(8)), n > 0 else { return nil }
        return n
    }

    static func videoNumber(_ src: String?) -> Int? {
        guard let src, src.hasPrefix("video:"), let n = Int(src.dropFirst(6)), n > 0 else { return nil }
        return n
    }

    /// A web address written as a picture that isn't one of the thread's
    /// own: shown as a link to open, never fetched by the app. Only pictures
    /// Threadbear stored (`image(src:seq:)`, URLs into the backend's file
    /// storage) load by themselves; an agent's or another Mac's address
    /// could be anyone's server or one on Mike's own network, and loading it
    /// would tell them he's reading (Daybreak findings 129 and 133, 15 Nov
    /// 2026; SECURITY.md, "Pictures in replies"). Anything else unmatched is
    /// on the Mac.
    public static func webLink(_ src: String) -> URL? {
        let lower = src.lowercased()
        guard lower.hasPrefix("https://") || lower.hasPrefix("http://"), let url = URL(string: src), url.host?.isEmpty == false else { return nil }
        return url
    }

    /// Pinned pictures by the message they go under: the turn's reply, the
    /// first message from the agent on show at or after the pin, as the pin's
    /// own line is folded away with the work. `trailing` have no reply yet.
    public func pinned(in items: [ThreadItem]) -> (under: [Int: [MessageImage]], trailing: [MessageImage]) {
        let replies = items.compactMap { item -> Int? in
            if case let .message(m) = item, m.role == .assistant { m.seq } else { nil }
        }
        var under: [Int: [MessageImage]] = [:]
        var trailing: [MessageImage] = []
        // At most maxPictures under one reply, or trailing: a runner key can
        // pin hundreds of stored pictures to one message, and each is a
        // download and a bitmap (Daybreak finding 130).
        for image in images where image.pinned == true {
            if let reply = replies.first(where: { $0 >= image.seq }) {
                if under[reply, default: []].count < MarkdownBlock.maxPictures { under[reply, default: []].append(image) }
            } else if trailing.count < MarkdownBlock.maxPictures {
                trailing.append(image)
            }
        }
        return (under, trailing)
    }
}

/// A thread as shown: messages, with the tool calls between two of them
/// gathered into one run.
public enum ThreadItem: Identifiable, Hashable, Sendable {
    case message(PhoneMessage)
    case tools([PhoneMessage])
    /// A finished turn's work, folded into one "Worked for 2m 13s" line
    /// (Turns.fold).
    case worked(WorkedTurn)
    /// "6 min later · Mine the repo finished" before a turn the agent
    /// started by itself (Turns.fold).
    case gap(TurnGap)
    /// "Moved to alex@example.org: mike@example.net hit its 5-hour limit":
    /// the runner's line when a thread's login ran out (Turns.fold).
    case note(PhoneMessage)
    /// The email or message that woke the thread, in place of the runner's
    /// message or note that brought it (Turns.fold).
    case reply(PhoneMessage)

    public var id: Int {
        switch self {
        case let .message(m): m.seq
        case let .note(m), let .reply(m): m.seq
        case let .tools(items): items.first?.seq ?? 0
        // Negative, so it never meets the seq of the message it folds.
        case let .worked(w): -(w.items.first?.id ?? 0) - 1
        // Further down still, clear of any worked line's.
        case let .gap(g): -g.seq - 1_000_000_000
        }
    }

    public static func group(_ messages: [PhoneMessage]) -> [ThreadItem] {
        var out: [ThreadItem] = []
        // One drawn as its sender's goes where it came in (Turns.fold).
        for m in messages where !Turns.bringsReply(m) {
            if m.role == .note {
                out.append(.note(m))
            } else if m.role == .tool {
                if case var .tools(items)? = out.last {
                    items.append(m)
                    out[out.count - 1] = .tools(items)
                } else {
                    out.append(.tools([m]))
                }
            } else {
                out.append(.message(m))
            }
        }
        return out
    }
}

public struct ThreadDetail: Codable, Sendable, Hashable {
    public var thread: PhoneThread
    public var messages: [PhoneMessage]
    public init(thread: PhoneThread, messages: [PhoneMessage]) {
        self.thread = thread
        self.messages = messages
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        thread = try c.decode(PhoneThread.self, forKey: .thread)
        messages = ((try? c.decodeIfPresent(LossyList<PhoneMessage>.self, forKey: .messages)) ?? nil)?.elements ?? []
    }
}

/// A list read one item at a time: an item this build can't read (a role
/// it doesn't know, a field shaped the way a newer backend sends it) is
/// skipped and the rest still show. Decoded as a plain array, one such
/// message hid the whole thread page, and one such row ended a live list
/// (9 Nov review). As the Mac's LossyArray.
public struct LossyList<Element: Decodable>: Decodable {
    public var elements: [Element]

    public init(from decoder: Decoder) throws {
        var container = try decoder.unkeyedContainer()
        var elements: [Element] = []
        while !container.isAtEnd {
            if let element = try? container.decode(Element.self) {
                elements.append(element)
            } else if (try? container.decode(JSONValue.self)) == nil {
                // Can't even step past it: stop rather than spin.
                break
            }
        }
        self.elements = elements
    }
}

extension LossyList: Sendable where Element: Sendable {}

/// A list the backend's answers decode leniently (Backend.decode).
protocol LossyListDecodable {
    static func decodeLossily(_ data: Data) throws -> Any
}

extension Array: LossyListDecodable where Element: Decodable {
    static func decodeLossily(_ data: Data) throws -> Any {
        try JSONDecoder().decode(LossyList<Element>.self, from: data).elements
    }
}

/// The Tasks button's count: `tone` is "red" when any is overdue, else "amber".
/// A task of the user's an agent says it finished, and the thread whose Done
/// card it waits on (backend API 161, phone:runners `agentFinished`).
public struct PhoneAgentFinished: Codable, Sendable, Hashable {
    public var taskId: String
    public var threadId: String
    public init(taskId: String, threadId: String) {
        self.taskId = taskId
        self.threadId = threadId
    }
}

public struct PhoneTaskBadge: Codable, Sendable, Hashable {
    public var count: Int
    public var tone: String
    public init(count: Int, tone: String) {
        self.count = count
        self.tone = tone
    }
}

/// One Tasks badge pill (backend API 164, runner/src/task-badge.ts
/// taskBadges): the open tasks the saved view holding `color` matches, and
/// that view's name (docs/protocol/task-workspace.md, "The Tasks badge").
public struct PhoneTaskBadgeCount: Codable, Sendable, Hashable {
    public var color: String
    public var count: Int
    public var view: String
    public init(color: String, count: Int, view: String) {
        self.color = color
        self.count = count
        self.view = view
    }

    /// The colours the pills stack in, top first.
    public static let order = ["red", "amber", "blue"]

    /// The pills a runner's `taskBadges` draws: each colour once, with a
    /// count, red, amber then blue. A colour this version doesn't know is
    /// left out.
    public static func pills(_ badges: [PhoneTaskBadgeCount]) -> [PhoneTaskBadgeCount] {
        order.compactMap { color in badges.first { $0.color == color }.flatMap { $0.count > 0 ? $0 : nil } }
    }

    /// What VoiceOver reads for the pills: each count and its view.
    public static func spoken(_ pills: [PhoneTaskBadgeCount]) -> String {
        pills.map { "\($0.count) in \($0.view)" }.joined(separator: ", ")
    }
}

public struct PhoneRunner: Codable, Sendable, Hashable, Identifiable {
    public var id: String { runnerId }
    public var runnerId: String
    public var name: String
    public var version: String?
    @FlexibleDate public var lastSeenAt: Date
    public var draining: Bool?
    /// In the order Mike set (backend API 56), so it can be a new thread's
    /// automatic choice. A runner he hasn't placed (with no order, every one
    /// but the main Mac) is only ever picked by hand.
    public var placed: Bool?
    /// The main Mac (backend API 56): heartbeating with the owner key. A new
    /// thread waits for it when none of the placed runners is online.
    public var main: Bool?
    /// Usage pools configured on this runner (backend API 107).
    public var usagePools: [PhoneUsagePool]?
    /// Runner's default pool, login, models and efforts (backend API 107).
    public var defaults: PhoneRunnerDefaults?
    public var taskWorkspace: Bool?
    /// It answers a task's Ask librarian box (`phone:askTask`, backend API
    /// 177). Nil from a runner before, which would never answer.
    public var askTask: Bool?
    /// Open tasks overdue, due today or urgent (backend API 148,
    /// runner/src/task-badge.ts), for the Tasks button. Nil when none is.
    public var taskBadge: PhoneTaskBadge?
    /// The saved views' badges (backend API 164): a pill per view holding a
    /// colour. Empty when none counts anything; nil from a runner before,
    /// which shows `taskBadge` instead.
    public var taskBadges: [PhoneTaskBadgeCount]?
    /// The open tasks an agent says it finished (backend API 161), for the
    /// Tasks page's "Agent finished". Nil when none is.
    public var agentFinished: [PhoneAgentFinished]?
    /// One thread's box on a virtual runner: it runs that thread only, so
    /// nothing new starts on it (phone:carryOn refuses). Absent from
    /// backends that don't say, which offer the start and let it refuse.
    public var box: Bool?

    public init(runnerId: String, name: String, version: String? = nil, lastSeenAt: Date, draining: Bool? = nil, placed: Bool? = nil, main: Bool? = nil, usagePools: [PhoneUsagePool]? = nil, defaults: PhoneRunnerDefaults? = nil) {
        self.runnerId = runnerId
        self.name = name
        self.version = version
        self._lastSeenAt = FlexibleDate(wrappedValue: lastSeenAt)
        self.draining = draining
        self.placed = placed
        self.main = main
        self.usagePools = usagePools
        self.defaults = defaults
    }

    /// The runner writes a heartbeat every 60 s; three missed is offline.
    public static let offlineAfter: TimeInterval = 180

    public func isOnline(at now: Date) -> Bool { now.timeIntervalSince(lastSeenAt) < Self.offlineAfter }
}

public struct PhoneIdentity: Codable, Sendable, Hashable {
    public var name: String
    @OptionalFlexibleDate public var expiresAt: Date?
    /// The backend's API version (convex/version.ts). Missing from backends
    /// deployed before there was one.
    public var apiVersion: Int?
    /// The backend can't send notifications (a self-hosted one, which the
    /// push relay doesn't reach: docs/self-hosting.md). Missing means it can.
    public var pushOff: Bool?
    /// The website's address, where a shared thread's link goes
    /// (ThreadSharing.site). Missing from older backends.
    public var site: String?
    public var sendsNotifications: Bool { pushOff != true }
    public init(name: String, expiresAt: Date?, apiVersion: Int? = nil, pushOff: Bool? = nil, site: String? = nil) {
        self.name = name
        self._expiresAt = OptionalFlexibleDate(wrappedValue: expiresAt)
        self.apiVersion = apiVersion
        self.pushOff = pushOff
        self.site = site
    }
}

/// Whether the backend on the Mac is new enough for this build of the app.
/// The App Store app meets backends of every age (everyone's Threadbear
/// updates on its own schedule), so it says when one is too old rather than
/// failing in odd ways. docs/setup-and-updates.md section 2.4.
/// One video queued with `phone:send` or `phone:create` (backend API 114):
/// 1 storage id for a compressed clip up to 10 MB, or up to 12 chunk storage ids.
public struct PhoneVideoUpload: Codable, Sendable, Hashable {
    public let chunks: [String]
    public let name: String?

    public init(chunks: [String], name: String? = nil) {
        self.chunks = chunks
        self.name = name
    }
}

public enum BackendCompatibility {
    /// The lowest backend API version this app works with. Raise it only when
    /// the app starts relying on something a newer backend added.
    public static let minimumAPIVersion = 1
    /// The newest backend API this app knows. From 2 a thread's messages come
    /// from phone:messages (every message and tool line, paged in Convex);
    /// an older backend still gets phone:thread and the runner's paging.
    public static let currentAPIVersion = 124
    public static let messagePagesAPIVersion = 2
    /// From 79 phone:messages gives a login's notes to an app that asks.
    public static let loginNotesAPIVersion = 79
    /// From 3 each phone chooses when it's notified (phone:setNotifications).
    public static let notificationSettingAPIVersion = 3
    /// From 4 registerDevice takes the phone's relay key.
    public static let pushKeyAPIVersion = 4
    /// From 5 phone:projects rows carry each project's icon (a symbol, and
    /// a picture as a URL). Older backends answer the same query without it.
    public static let projectIconsAPIVersion = 5
    /// From 14 thread rows carry the open card of asks and the done card's
    /// next steps, and phone:send takes answers. Older backends leave them
    /// out, and the phone shows neither card.
    public static let asksAPIVersion = 14
    /// From 15 thread rows carry needs, pendingReviews and waitingForRoom,
    /// so the inbox's sections match the Mac's. Older backends leave them
    /// out, and a thread with a schedule waits unless it needs Mike in a
    /// way the phone can see.
    public static let sectionsAPIVersion = 15
    /// From 16 phone:search finds archived threads past the den's newest
    /// 100. Older backends don't have it, and the search stops at those.
    public static let searchAPIVersion = 16
    /// From 74 phone:search takes `everywhere`: threads in any list, matched
    /// by the librarian's search words and by any message's text too.
    public static let searchEverywhereAPIVersion = 74
    /// From 17 phone:counts says how many threads are hibernating and
    /// archived, for the folded headings. Older backends don't have it, so
    /// those headings show no number until opened.
    public static let countsAPIVersion = 17
    /// From 18 a message can carry photos (phone:imageUploadUrl). Older
    /// backends can't take them, so the phone doesn't offer them.
    public static let photosAPIVersion = 18
    /// From 114 a message can carry compressed or chunked videos (`videos` on
    /// phone:send and phone:create). Older backends refuse the field.
    public static let videosAPIVersion = 114
    /// From 20 accounts carry their models and phone:create takes an effort,
    /// for the new thread pickers. Older backends get neither picker.
    public static let modelsAPIVersion = 20
    /// From 27 threads can be starred (phone:update's `star`). Older backends
    /// would refuse it, so the phone doesn't offer it.
    public static let starsAPIVersion = 27
    /// From 8 phone:share shares a thread by link (and thread rows carry
    /// `share` from 7). Older backends don't have it, so the phone doesn't offer it.
    public static let shareAPIVersion = 8
    /// From 35 a thread row's pendingApproval can be a secret card, answered
    /// sealed with phone:secret. An older backend has neither, so the phone
    /// says to answer it on the Mac.
    public static let secretsAPIVersion = 35
    /// From 42 phone:update's archive can carry a verdict, how the thread
    /// went (the done card's Archive menu). Older backends refuse the extra
    /// field, so the done card archives straight away there, as before.
    public static let archiveVerdictAPIVersion = 42
    /// From 43 phone:threadsSince: the inbox's changes rather than the whole
    /// list for every row written.
    public static let threadChangesAPIVersion = 43
    /// From 45 phone:wakes, a small row per active schedule, for the
    /// inbox's Hibernating section. Older backends get phone:schedules whole.
    public static let wakesAPIVersion = 45
    /// From 56 runners have an order (phone:setRunnerOrder) and phone:runners
    /// lists them in it, so the new thread sheet can offer a runner, starting
    /// on the first one online. Older backends get no runner picker.
    public static let runnerOrderAPIVersion = 56
    /// From 57 phone:waiting lists a thread's messages its runner hasn't
    /// taken yet, and phone:cancel takes one back. Older backends have
    /// neither, so the phone only shows a line for the last one it sent.
    public static let waitingSendsAPIVersion = 57
    /// From 62 phone:slashCommands asks a thread's runner for its slash
    /// commands, for the palette over the reply box. Older backends get no
    /// palette; what's typed still runs as a command.
    public static let slashCommandsAPIVersion = 62
    /// From 175 phone:prStates asks a thread's runner for the title and state
    /// of the PRs its replies link to. Older backends leave their pills with
    /// what the link says.
    public static let prStatesAPIVersion = 175
    /// From 69 phone:interrupt stops a thread's running turn, so Send turns
    /// into Stop while one runs with nothing typed. Older backends have no Stop.
    public static let stopAPIVersion = 69
    /// From 37 phone:images watches a thread's pictures from a seq on, so a
    /// picture that finishes uploading after its row has left the live page
    /// still turns up.
    public static let imagesAPIVersion = 37
    /// From 86 phone:designReviews and phone:respondReview read and answer a
    /// thread's design reviews through its runner, and phone:reviewImages
    /// follows their stills. Older backends: a review opens on the Mac.
    public static let designReviewsAPIVersion = 86
    /// From 106 a review's shots carry the agent's marks and their video or
    /// sound, and phone:respondReview takes the phone's own marks. Older
    /// backends: no Mark button, and the board shows stills only.
    public static let reviewMarksAPIVersion = 106
    /// From 107 runners carry usagePools and defaults, thread rows carry
    /// poolId/modelInUse/effort/effortInUse, accounts carry model descriptions
    /// and planEnded, phone:create takes poolId/provider, and phone:update can
    /// change a thread's pool, login, provider, model or effort.
    public static let mobilePickerAPIVersion = 107
    /// From 116 starred models in the model picker sync through Convex
    /// (`phone:starredModels`, `phone:setStarredModels`).
    public static let starredModelsAPIVersion = 116
    /// From 118 cross-device user preferences sync through Convex
    /// (`phone:userPrefs`, `phone:setUserPrefs`).
    public static let userPrefsAPIVersion = 118
    /// From 124 a project's tasks and open questions (`phone:projectTasks`,
    /// `phone:setTaskState`), on the project sheet.
    public static let projectTasksAPIVersion = 124
    /// From 129 visitor access requests on private hosted HTML pages
    /// (`phone:artifactAccessRequests`, `phone:resolveArtifactAccessRequest`).
    public static let artifactAccessRequestsAPIVersion = 129
    /// From 147 `phone:createTask` takes `details` and `threadId`, so a Done
    /// card's follow-up can be saved as a task (Save as task on its row).
    public static let saveFollowUpAPIVersion = 147
    /// From 153 `phone:createTask` takes `autoFields`, `list`, `priority`,
    /// `due` and `kind`: the New task box's chips, with the runner filling in
    /// the ones left on automatic.
    public static let taskAutoFillAPIVersion = 153
    /// From 155 `phone:updateTask` changes a task's state, list, priority,
    /// due date, projects, tags, title and details from the phone. Older
    /// backends can only tick a task off or open it again (`phone:setTaskState`).
    public static let taskEditAPIVersion = 155
    /// From 156 phone:update's unarchive can carry the verdict
    /// `shouldHaveShown` (Quiet inbox shouldn't have hidden it), for the
    /// Should've shown me button in an archive note's box. Older backends
    /// refuse the extra field, so the phone doesn't offer the button.
    public static let shouldHaveShownAPIVersion = 156
    /// From 161 a runner lists the tasks an agent says it finished, and
    /// phone:update's taskClosing takes `settle` (the user says it isn't).
    /// Older backends refuse settle, so the phone doesn't send it.
    public static let agentFinishedAPIVersion = 161
    /// From 166 `phone:carryOn` starts a done card follow-up in a new thread
    /// of its own (Start it in a new thread in the row's menu). Older
    /// backends don't know it, so the phone doesn't offer it.
    public static let carryOnAPIVersion = 166
    /// From 177 `phone:askTask` and `phone:applyTaskChanges` ask a task's
    /// librarian (LibrarianReach). Older backends don't know them.
    public static let askTaskAPIVersion = 177

    /// Whether a done card row offers Start it in a new thread: from 166,
    /// and not on a thread's box on a virtual runner, which starts nothing
    /// new. Nor before the thread's runner is listed, as it may be a box.
    /// `fake` is the demo's sample threads.
    public static func offersCarryOn(apiVersion: Int?, fake: Bool = false, runner: PhoneRunner?) -> Bool {
        guard fake || (apiVersion ?? 0) >= carryOnAPIVersion, let runner else { return false }
        return runner.box != true
    }

    /// The line to show, or nil when the backend is fine.
    public static func problem(_ identity: PhoneIdentity) -> String? {
        let version = identity.apiVersion ?? 0
        guard version < minimumAPIVersion else { return nil }
        return "Threadbear on your Mac is older than this app expects, so some things may not work. Update it on the Mac."
    }
}

/// Synced model-picker favourites (`phone:starredModels`, `phone:setStarredModels`, API 116).
public struct StarredModelsSnapshot: Codable, Sendable, Equatable {
    public var models: [String]
    public var rev: Int

    public init(models: [String], rev: Int) {
        self.models = models
        self.rev = rev
    }
}

/// Pending visitor request group to view a private hosted HTML page (`phone:artifactAccessRequests`, API 129).
public struct ArtifactAccessRequest: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var slug: String
    public var title: String
    public var pushId: String?
    public var count: Int?
    public var requesterName: String?
    public var requestedAt: Double
    public var artifactUpdatedAt: Double?

    public init(id: String, slug: String, title: String, pushId: String? = nil, count: Int? = nil, requesterName: String? = nil, requestedAt: Double = 0, artifactUpdatedAt: Double? = nil) {
        self.id = id
        self.slug = slug
        self.title = title
        self.pushId = pushId
        self.count = count
        self.requesterName = requesterName
        self.requestedAt = requestedAt
        self.artifactUpdatedAt = artifactUpdatedAt
    }

    public var headline: String {
        let total = max(1, count ?? 1)
        let more = total - 1
        if let who = requesterName?.trimmingCharacters(in: .whitespacesAndNewlines), !who.isEmpty {
            if more == 0 { return "“\(who)” asked to view “\(title)”" }
            if more == 1 { return "“\(who)” and 1 other asked to view “\(title)”" }
            return "“\(who)” and \(more) others asked to view “\(title)”"
        }
        if more == 0 { return "Someone asked to view “\(title)”" }
        return "\(total) people asked to view “\(title)”"
    }
}

public struct ArtifactAccessResolveOutcome: Codable, Sendable, Equatable {
    public var ok: Bool
    public var visibility: String?
    public var changed: Bool
    public var error: String?

    public init(ok: Bool, visibility: String? = nil, changed: Bool = false, error: String? = nil) {
        self.ok = ok
        self.visibility = visibility
        self.changed = changed
        self.error = error
    }
}

/// Wayne Sutton's bear accent colours (matching desktop `style::Accent`), synced via `userPrefs.accent`.
public enum AccentChoice: String, CaseIterable, Codable, Sendable, Identifiable {
    case system, fur, honey, berry, rose, plum, sky, moss, slate

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .system: "System Blue"
        case .fur: "Fur"
        case .honey: "Honey"
        case .berry: "Berry"
        case .rose: "Rose"
        case .plum: "Plum"
        case .sky: "Sky"
        case .moss: "Moss"
        case .slate: "Slate"
        }
    }

    /// 24-bit RGB hex matching desktop `style::Accent::rgb`, or nil for the system default.
    public var rgb: UInt32? {
        switch self {
        case .system: nil
        case .fur: 0xD69454
        case .honey: 0xE0A33A
        case .berry: 0xC2414B
        case .rose: 0xD9668C
        case .plum: 0x8A5CC2
        case .sky: 0x3E8ED0
        case .moss: 0x5E9B4F
        case .slate: 0x6B7280
        }
    }

    public static func fromName(_ name: String?) -> AccentChoice {
        guard let name else { return .system }
        return AccentChoice(rawValue: name) ?? .system
    }
}

/// Last-used new-thread picker choices synced across Mac and phones (`userPrefs.lastPicker`, API 118).
public struct LastPickerPrefs: Codable, Sendable, Equatable {
    public var poolId: String?
    public var poolProviders: [String: String]?
    public var models: [String: String]?
    public var efforts: [String: String]?

    public init(poolId: String? = nil, poolProviders: [String: String]? = nil, models: [String: String]? = nil, efforts: [String: String]? = nil) {
        self.poolId = poolId?.isEmpty == false ? poolId : nil
        self.poolProviders = poolProviders?.isEmpty == false ? poolProviders : nil
        self.models = models?.isEmpty == false ? models : nil
        self.efforts = efforts?.isEmpty == false ? efforts : nil
    }

    public var isEmpty: Bool {
        poolId == nil && (poolProviders?.isEmpty ?? true) && (models?.isEmpty ?? true) && (efforts?.isEmpty ?? true)
    }

    public func toJSONValue() -> JSONValue {
        var obj: [String: JSONValue] = [:]
        if let poolId, !poolId.isEmpty { obj["poolId"] = .string(poolId) }
        if let poolProviders, !poolProviders.isEmpty {
            obj["poolProviders"] = .object(poolProviders.mapValues(JSONValue.string))
        }
        if let models, !models.isEmpty {
            obj["models"] = .object(models.mapValues(JSONValue.string))
        }
        if let efforts, !efforts.isEmpty {
            obj["efforts"] = .object(efforts.mapValues(JSONValue.string))
        }
        return .object(obj)
    }
}

/// Partial update to cross-device user preferences (`phone:setUserPrefs`, API 118).
public struct UserPrefsPatch: Sendable, Equatable {
    public var recentSlash: [String]?
    public var lastPicker: LastPickerPrefs?
    public var accent: String?
    public var dictationWords: [String]?

    public init(recentSlash: [String]? = nil, lastPicker: LastPickerPrefs? = nil, accent: String? = nil, dictationWords: [String]? = nil) {
        self.recentSlash = recentSlash
        self.lastPicker = lastPicker
        self.accent = accent
        self.dictationWords = dictationWords
    }

    public var isEmpty: Bool {
        recentSlash == nil && lastPicker == nil && accent == nil && dictationWords == nil
    }

    public mutating func merge(_ other: UserPrefsPatch) {
        if let v = other.recentSlash { recentSlash = v }
        if let v = other.lastPicker { lastPicker = v }
        if let v = other.accent { accent = v }
        if let v = other.dictationWords { dictationWords = v }
    }

    public mutating func fillMissing(from baseline: UserPrefsPatch) {
        if recentSlash == nil { recentSlash = baseline.recentSlash }
        if lastPicker == nil { lastPicker = baseline.lastPicker }
        if accent == nil { accent = baseline.accent }
        if dictationWords == nil { dictationWords = baseline.dictationWords }
    }

    public func hasField(_ field: String) -> Bool {
        switch field {
        case "recentSlash": recentSlash != nil
        case "lastPicker": lastPicker != nil
        case "accent": accent != nil
        case "dictationWords": dictationWords != nil
        default: false
        }
    }

    public func withoutFields(in other: UserPrefsPatch) -> UserPrefsPatch {
        UserPrefsPatch(
            recentSlash: other.recentSlash == nil ? recentSlash : nil,
            lastPicker: other.lastPicker == nil ? lastPicker : nil,
            accent: other.accent == nil ? accent : nil,
            dictationWords: other.dictationWords == nil ? dictationWords : nil
        )
    }

    public func toJSONValue() -> JSONValue {
        var obj: [String: JSONValue] = [:]
        if let recentSlash { obj["recentSlash"] = .array(recentSlash.map(JSONValue.string)) }
        if let lastPicker { obj["lastPicker"] = lastPicker.toJSONValue() }
        if let accent { obj["accent"] = .string(accent) }
        if let dictationWords { obj["dictationWords"] = .array(dictationWords.map(JSONValue.string)) }
        return .object(obj)
    }
}

/// Cross-device user preferences snapshot (`phone:userPrefs`, `phone:setUserPrefs`, API 118).
public struct UserPrefsSnapshot: Codable, Sendable, Equatable {
    public var recentSlash: [String]?
    public var lastPicker: LastPickerPrefs?
    public var accent: String?
    public var dictationWords: [String]?
    /// The Mac's saved task views (API 158), read only here. Nil when none
    /// were ever synced; a view that can't be read is left out, not the list.
    public var taskViews: [SavedTaskView]?
    public var revs: [String: Int]

    public init(recentSlash: [String]? = nil, lastPicker: LastPickerPrefs? = nil, accent: String? = nil, dictationWords: [String]? = nil,
                taskViews: [SavedTaskView]? = nil, revs: [String: Int] = [:]) {
        self.recentSlash = recentSlash
        self.lastPicker = lastPicker
        self.accent = accent
        self.dictationWords = dictationWords
        self.taskViews = taskViews
        self.revs = revs
    }

    private enum CodingKeys: String, CodingKey { case recentSlash, lastPicker, accent, dictationWords, taskViews, revs }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        recentSlash = try c.decodeIfPresent([String].self, forKey: .recentSlash)
        lastPicker = try c.decodeIfPresent(LastPickerPrefs.self, forKey: .lastPicker)
        accent = try c.decodeIfPresent(String.self, forKey: .accent)
        dictationWords = try c.decodeIfPresent([String].self, forKey: .dictationWords)
        taskViews = try c.decodeIfPresent(JSONValue.self, forKey: .taskViews).map(SavedTaskView.listViews)
        revs = try c.decode([String: Int].self, forKey: .revs)
    }

    public func rev(for field: String) -> Int {
        revs[field] ?? 0
    }
}

public enum CommandState: String, Codable, Sendable {
    case pending, taken, done, failed
}

public struct CommandStatus: Codable, Sendable, Hashable {
    public var state: CommandState
    public var note: String?
    public var threadId: String?
    /// A slashCommands command's answer (API 62): phone:command's `result`.
    /// Anything that isn't a list of commands reads as none.
    public var commands: [SlashCommand]?
    public var designReviews: DesignReviewResult?
    /// A prStates command's answer (API 175).
    public var prs: [PRFact]?
    /// An askTask command's answer (API 177).
    public var librarian: LibrarianReply?
    public init(state: CommandState, note: String? = nil, threadId: String? = nil, commands: [SlashCommand]? = nil) {
        self.state = state
        self.note = note
        self.threadId = threadId
        self.commands = commands
        self.designReviews = nil
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(state, forKey: .state)
        try c.encodeIfPresent(note, forKey: .note)
        try c.encodeIfPresent(threadId, forKey: .threadId)
        if let designReviews { try c.encode(designReviews, forKey: .commands) }
        else { try c.encodeIfPresent(commands, forKey: .commands) }
    }

    private enum CodingKeys: String, CodingKey { case state, note, threadId, commands = "result" }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        state = try c.decode(CommandState.self, forKey: .state)
        note = try c.decodeIfPresent(String.self, forKey: .note)
        threadId = try c.decodeIfPresent(String.self, forKey: .threadId)
        commands = try? c.decodeIfPresent([SlashCommand].self, forKey: .commands)
        prs = try? c.decodeIfPresent([PRFact].self, forKey: .commands)
        librarian = try? c.decodeIfPresent(LibrarianReply.self, forKey: .commands)
        // A design review comes as JSON text (phone:command, API 86), as its
        // notes' keys are option ids Convex can't take as object keys.
        if let text = try? c.decodeIfPresent(String.self, forKey: .commands) {
            designReviews = try? JSONDecoder().decode(DesignReviewResult.self, from: Data(text.utf8))
        } else {
            designReviews = try? c.decodeIfPresent(DesignReviewResult.self, forKey: .commands)
        }
    }
}

/// phone:counts (backend API 16): how many threads are hibernating and
/// archived, uncapped. Convex numbers, so Doubles on the wire.
public struct PhoneCounts: Codable, Sendable, Hashable {
    public var hibernating: Int
    public var den: Int

    public init(hibernating: Int, den: Int) {
        self.hibernating = hibernating
        self.den = den
    }

    private enum Keys: String, CodingKey { case hibernating, den }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        hibernating = (try? c.decodeIfPresent(Double.self, forKey: .hibernating)).flatMap { $0 }?.wholeCount() ?? 0
        den = (try? c.decodeIfPresent(Double.self, forKey: .den)).flatMap { $0 }?.wholeCount() ?? 0
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(hibernating, forKey: .hibernating)
        try c.encode(den, forKey: .den)
    }
}

public enum ThreadsView: String, Sendable, CaseIterable {
    case inbox, hibernating, den
}

/// How a thread went, picked when archiving it from the done card (backend
/// API 42), so later sweeps know it was archived on purpose and how it went.
public enum ArchiveVerdict: String, Sendable, Hashable, CaseIterable {
    case worked, didntWork, notNeeded
}

/// Why a thread is brought back: Quiet inbox shouldn't have hidden it,
/// which teaches it to show threads like this.
public enum UnarchiveVerdict: String, Sendable, Hashable, CaseIterable {
    case shouldHaveShown
}

/// A nullable field in a thread settings update: omit, send null, or send a value.
public enum SettingsField: Sendable, Hashable {
    case keep
    case clear
    case set(String)

    public var json: JSONValue? {
        switch self {
        case .keep: nil
        case .clear: .null
        case let .set(value): .string(value)
        }
    }
}

/// Model, effort, pool or login change sent via phone:update (backend API 107).
public struct ThreadSettingsChange: Sendable, Hashable {
    public var accountId: String?
    public var poolId: SettingsField
    public var provider: String?
    public var model: SettingsField
    public var effort: SettingsField

    public init(
        accountId: String? = nil,
        poolId: SettingsField = .keep,
        provider: String? = nil,
        model: SettingsField = .keep,
        effort: SettingsField = .keep
    ) {
        self.accountId = accountId
        self.poolId = poolId
        self.provider = provider
        self.model = model
        self.effort = effort
    }

    public var isEmpty: Bool {
        accountId == nil && poolId == .keep && provider == nil && model == .keep && effort == .keep
    }

    public var json: JSONValue {
        var out: [String: JSONValue] = [:]
        if let accountId { out["accountId"] = .string(accountId) }
        if let pool = poolId.json { out["poolId"] = pool }
        if let provider { out["provider"] = .string(provider) }
        if let model = model.json { out["model"] = model }
        if let effort = effort.json { out["effort"] = effort }
        return .object(out)
    }
}

public enum ThreadChange: Sendable, Hashable {
    case snooze(until: Date)
    case snoozeUntilRestart
    case wake
    case archive
    /// Archive with a verdict: only for a backend of
    /// `BackendCompatibility.archiveVerdictAPIVersion` or later.
    case archiveWithVerdict(ArchiveVerdict)
    case unarchive
    /// Bring back with a verdict: only for a backend of
    /// `BackendCompatibility.shouldHaveShownAPIVersion` or later.
    case unarchiveWithVerdict(UnarchiveVerdict)
    case markSeen
    case rename(String)
    case star(Bool)
    /// Change model, effort, pool or login (backend API 107).
    case settings(ThreadSettingsChange)
    /// The done card's Tasks strip (backend API 145): tick or untick a task
    /// that closes with the thread.
    case taskClosing(taskId: String, on: Bool)
    /// The user says a task an agent finished isn't (backend API 161): the
    /// runner drops its note, and nothing else changes.
    case taskNotFinished(taskId: String)

    var json: JSONValue {
        switch self {
        case let .snooze(until): ["snooze": ["until": .string(ISODate.string(until))]]
        case .snoozeUntilRestart: ["snooze": ["untilRestart": true]]
        case .wake: ["wake": true]
        case .archive: ["archive": true]
        case let .archiveWithVerdict(verdict): ["archive": true, "verdict": .string(verdict.rawValue)]
        case .unarchive: ["unarchive": true]
        case let .unarchiveWithVerdict(verdict): ["unarchive": true, "verdict": .string(verdict.rawValue)]
        case .markSeen: ["markSeen": true]
        case let .rename(title): ["title": .string(title)]
        case let .star(on): ["star": .bool(on)]
        case let .settings(change): change.json
        case let .taskClosing(taskId, on): ["taskClosing": ["taskId": .string(taskId), "on": .bool(on)]]
        case let .taskNotFinished(taskId): ["taskClosing": ["taskId": .string(taskId), "on": false, "settle": true]]
        }
    }
}


/// An optional routing hint must not make an otherwise readable thread disappear.
@propertyWrapper
public struct OptionalCoordinatorProject: Codable, Sendable, Hashable {
    public var wrappedValue: String?

    public init(wrappedValue: String?) {
        self.wrappedValue = wrappedValue.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
    }

    public init(from decoder: Decoder) throws {
        self.init(wrappedValue: try? decoder.singleValueContainer().decode(String.self))
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(wrappedValue)
    }
}

extension KeyedDecodingContainer {
    public func decode(_ type: OptionalCoordinatorProject.Type, forKey key: Key) throws -> OptionalCoordinatorProject {
        try decodeIfPresent(type, forKey: key) ?? OptionalCoordinatorProject(wrappedValue: nil)
    }
}

extension KeyedEncodingContainer {
    public mutating func encode(_ value: OptionalCoordinatorProject, forKey key: Key) throws {
        if let id = value.wrappedValue { try encode(id, forKey: key) }
    }
}
