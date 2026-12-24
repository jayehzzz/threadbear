import Foundation

// The librarian's box on a task: what was asked and answered, the buttons an
// answer came with, and when the box closes by itself. The Mac's rules
// (desktop/core/src/task_librarian.rs), asked through Convex.
// docs/protocol/task-workspace.md, "Asking the librarian about a task" and
// "Asking from the phone and the website".

/// A button the answer came with: `changes` is what it does, sent back as it
/// came, and `done` what the box says once it has.
public struct LibrarianOffer: Codable, Hashable, Sendable {
    public var label: String
    public var done: String
    public var changes: JSONValue

    public init(label: String, done: String, changes: JSONValue) {
        self.label = label
        self.done = done
        self.changes = changes
    }

    private enum Keys: String, CodingKey { case label, done, changes }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        label = try c.decodeIfPresent(String.self, forKey: .label) ?? ""
        done = try c.decodeIfPresent(String.self, forKey: .done) ?? ""
        changes = try c.decodeIfPresent(JSONValue.self, forKey: .changes) ?? .array([])
    }
}

/// An `askTask` command's `result`: the answer to a question, or only `undo`
/// after a button's changes or an Undo's.
public struct LibrarianReply: Codable, Hashable, Sendable {
    public var say: String?
    public var undo: JSONValue?
    public var offers: [LibrarianOffer]
    public var reason: String?

    public init(say: String? = nil, undo: JSONValue? = nil, offers: [LibrarianOffer] = [], reason: String? = nil) {
        self.say = say
        self.undo = undo
        self.offers = offers
        self.reason = reason
    }

    private enum Keys: String, CodingKey { case say, undo, offers, reason }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        say = try c.decodeIfPresent(String.self, forKey: .say)
        undo = try c.decodeIfPresent(JSONValue.self, forKey: .undo)
        offers = try c.decodeIfPresent([LibrarianOffer].self, forKey: .offers) ?? []
        reason = try c.decodeIfPresent(String.self, forKey: .reason)
    }
}

/// Why something asked of the librarian didn't happen, in words to show.
public struct LibrarianProblem: Error, Hashable, Sendable {
    public var why: String
    public init(_ why: String) { self.why = why }
}

/// The conversation. Only the newest turn can have anything to press: a
/// question asked over the buttons of the last one leaves them.
public struct LibrarianTalk: Hashable, Sendable {
    /// Where a question has got to.
    public enum Step: Hashable, Sendable {
        /// With the Mac.
        case asking
        /// Answered with nothing to press.
        case said
        /// Answered, its buttons waiting to be pressed.
        case offering([LibrarianOffer])
        /// That button's change is being made; the others wait.
        case making([LibrarianOffer], at: Int)
        /// A change was made, and this puts it back.
        case changed(undo: JSONValue)
        /// Undo pressed.
        case puttingBack(undo: JSONValue)
    }

    /// One thing asked, and what came of it.
    public struct Turn: Hashable, Sendable {
        public var asked: String
        public var said = ""
        /// It couldn't be answered, or a press didn't work: why.
        public var problem: String?
        public var step = Step.asking
    }

    /// An earlier question and its answer, as `phone:askTask` takes them.
    public struct Earlier: Hashable, Sendable {
        public var asked: String
        public var said: String
        public init(asked: String, said: String) {
            self.asked = asked
            self.said = said
        }
    }

    public struct Question: Hashable, Sendable {
        public var text: String
        public var turns: [Earlier]
    }

    /// What the runner takes in one go, in UTF-16 units as Convex counts them.
    public static let textMax = 1000
    static let saidMax = 2000
    static let turnsSent = 6
    /// How long the box stays with nothing happening in it.
    public static let quiet: TimeInterval = 60

    public private(set) var turns: [Turn] = []

    public init() {}

    /// Something is with the Mac, so nothing else can be asked or pressed.
    public var isBusy: Bool {
        switch turns.last?.step {
        case .asking, .making, .puttingBack: true
        default: false
        }
    }

    private var isOffering: Bool {
        if case .offering = turns.last?.step { true } else { false }
    }

    /// A question goes to the Mac. Nil when it's blank or another is still
    /// out; else the words, with the earlier turns.
    public mutating func ask(_ text: String) -> Question? {
        let asked = text.trimmingCharacters(in: .whitespacesAndNewlines).cut(utf16: Self.textMax)
        guard !asked.isEmpty, !isBusy else { return nil }
        let answered = turns.filter { !$0.said.isEmpty }
            .suffix(Self.turnsSent)
            .map { Earlier(asked: $0.asked, said: $0.said.cut(utf16: Self.saidMax)) }
        if !turns.isEmpty { turns[turns.count - 1].step = .said }
        turns.append(Turn(asked: asked))
        return Question(text: asked, turns: answered)
    }

    /// The answer to the question that's out. False when none is.
    @discardableResult
    public mutating func land(_ reply: LibrarianReply) -> Bool {
        guard var turn = turns.last, turn.step == .asking else { return false }
        turn.said = reply.say ?? ""
        turn.problem = reply.reason ?? (turn.said.isEmpty ? "The librarian had no answer. Try again." : nil)
        turn.step = if let undo = reply.undo { .changed(undo: undo) } else if reply.offers.isEmpty { .said } else { .offering(reply.offers) }
        turns[turns.count - 1] = turn
        return true
    }

    /// One of the buttons pressed: the changes to send. Nil when it isn't
    /// there to press.
    public mutating func press(_ at: Int) -> JSONValue? {
        guard case let .offering(offers) = turns.last?.step, offers.indices.contains(at) else { return nil }
        turns[turns.count - 1].problem = nil
        turns[turns.count - 1].step = .making(offers, at: at)
        return offers[at].changes
    }

    /// The buttons turned down: nothing changes.
    @discardableResult
    public mutating func leave() -> Bool {
        guard isOffering else { return false }
        turns[turns.count - 1].said += "\nLeft as it was."
        turns[turns.count - 1].problem = nil
        turns[turns.count - 1].step = .said
        return true
    }

    /// Undo pressed: the changes that put it back.
    public mutating func undo() -> JSONValue? {
        guard case let .changed(undo) = turns.last?.step else { return nil }
        turns[turns.count - 1].problem = nil
        turns[turns.count - 1].step = .puttingBack(undo: undo)
        return undo
    }

    /// What came of a press or an Undo: what undoes it, or why not. A press
    /// that didn't work can be pressed again. False when none is out.
    @discardableResult
    public mutating func settle(_ result: Result<LibrarianReply, LibrarianProblem>) -> Bool {
        guard var turn = turns.last else { return false }
        var line = ""
        turn.problem = nil
        switch (turn.step, result) {
        case let (.making(offers, at), .success(reply)):
            turn.step = reply.undo.map { .changed(undo: $0) } ?? .said
            line = offers[at].done
        case let (.making(offers, _), .failure(problem)):
            turn.step = .offering(offers)
            turn.problem = problem.why
        case (.puttingBack, .success):
            turn.step = .said
            line = "Put back as it was."
        case let (.puttingBack(undo), .failure(problem)):
            turn.step = .changed(undo: undo)
            turn.problem = problem.why
        default:
            return false
        }
        if !line.isEmpty { turn.said += turn.said.isEmpty ? line : "\n" + line }
        turns[turns.count - 1] = turn
        return true
    }

    /// Whether the box goes by itself now. Never while an answer is on its
    /// way, something's half typed or being dictated, a button waits to be
    /// pressed, or the app isn't in front, as each means it isn't finished with.
    public func closesItself(typed: Bool, inFront: Bool, quietFor quiet: TimeInterval) -> Bool {
        quiet >= Self.quiet && !isBusy && !isOffering && !typed && inFront
    }

    /// A piece of an answer: words, or another task by id with its title.
    public enum Piece: Hashable, Sendable {
        case words(String)
        case task(id: String, title: String)
    }

    /// An answer cut at the tasks it names, `[#31 Title](task:t_…)`, whose
    /// titles have their brackets escaped.
    public static func pieces(_ said: String) -> [Piece] {
        var out: [Piece] = []
        var from = said.startIndex
        for match in said.matches(of: #/\[((?:\\.|[^\]\\])+)\]\(task:([^)\s]+)\)/#) {
            if from < match.range.lowerBound { out.append(.words(String(said[from..<match.range.lowerBound]))) }
            out.append(.task(id: String(match.2), title: String(match.1).replacing(#/\\(.)/#) { String($0.1) }))
            from = match.range.upperBound
        }
        if from < said.endIndex { out.append(.words(String(said[from...]))) }
        return out
    }
}

/// Whether the librarian can be asked from here now.
public enum LibrarianReach: Hashable, Sendable {
    case yes
    /// That Mac isn't online, so it wouldn't answer.
    case offline(String)
    /// The backend or that Mac's Threadbear is from before 177.
    case old(String)

    public static func check(_ runner: PhoneRunner?, apiVersion: Int?, now: Date) -> LibrarianReach {
        guard let runner else { return .offline("Your Mac") }
        guard (apiVersion ?? 0) >= BackendCompatibility.askTaskAPIVersion, runner.askTask == true else { return .old(runner.name) }
        return runner.isOnline(at: now) && runner.draining != true ? .yes : .offline(runner.name)
    }

    /// Why not, in words to show.
    public var why: String? {
        switch self {
        case .yes: nil
        case let .offline(name): "\(name) needs to be online for the librarian to answer."
        case let .old(name): "Update Threadbear on \(name) to ask the librarian from here."
        }
    }
}

/// A question or a press sent to the Mac and waited on. One it hasn't started
/// after 45 seconds is taken back, so it can't change anything later; one it
/// has started gets 2 and a half minutes in all.
public struct LibrarianCall: Sendable {
    var backend: any Backend
    var sendWait: Double = 30
    var startWait: Duration = .seconds(45)
    var answerWait: Duration = .seconds(95)
    /// A last look on a fresh subscription, for a phone back from the
    /// background, whose waits ran out while it heard nothing.
    var lastLook: Duration = .seconds(10)

    public init(_ backend: any Backend) { self.backend = backend }

    public func send(_ start: @escaping @Sendable (any Backend) async throws -> String) async -> Result<LibrarianReply, LibrarianProblem> {
        do {
            let backend = backend
            let id = try await Deadline.run(seconds: sendWait) { try await start(backend) }
            if let ended = try await end(of: id, within: startWait) { return Self.read(ended) }
            // An unanswered cancel says nothing either way: wait on.
            if (try? await Deadline.run(seconds: sendWait, { try await backend.cancel(id) })) == true {
                return .failure(LibrarianProblem("Your Mac isn’t answering, so nothing was changed. Try again when it’s awake."))
            }
            if let ended = try await end(of: id, within: answerWait) { return Self.read(ended) }
            if let ended = try await end(of: id, within: lastLook) { return Self.read(ended) }
            return .failure(LibrarianProblem("The librarian didn’t answer in time. If it changed something, you’ll see it on the task."))
        } catch {
            return .failure(LibrarianProblem(error.localizedDescription))
        }
    }

    private static func read(_ status: CommandStatus) -> Result<LibrarianReply, LibrarianProblem> {
        guard status.state == .done else { return .failure(LibrarianProblem(status.note ?? "Your Mac couldn’t do that.")) }
        return .success(status.librarian ?? LibrarianReply())
    }

    /// How the command ended, or nil if it hasn't in time.
    private func end(of id: String, within wait: Duration) async throws -> CommandStatus? {
        try await withThrowingTaskGroup(of: CommandStatus?.self) { group in
            group.addTask {
                for try await status in backend.command(id) {
                    if let status, status.state == .done || status.state == .failed { return status }
                }
                // The stream ended without an answer: the timer decides.
                try await Task.sleep(for: wait)
                return nil
            }
            group.addTask {
                try await Task.sleep(for: wait)
                return nil
            }
            defer { group.cancelAll() }
            return try await group.next() ?? nil
        }
    }
}

private extension String {
    /// At most this many UTF-16 units, never through the middle of a character.
    func cut(utf16 max: Int) -> String {
        guard utf16.count > max else { return self }
        var out = self[...]
        while out.utf16.count > max { out = out.dropLast() }
        return String(out)
    }
}
