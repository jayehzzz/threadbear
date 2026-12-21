import Foundation

/// A running council's stage bar (protocol threads.md, "A council"), as the
/// Mac and the website draw it: four dots on a line with the stage it's at
/// lit, a line per model, the minutes so far, and Finish now and Stop, which
/// send `/council finish` and `/council stop` as typing them would. Mike
/// picked it on 20 Dec 2026 over a live group chat and a note per stage.
/// The thread row carries it while one runs (backend API 157), and drops it
/// once it ends. Read leniently: a part this build can't read is left out,
/// never the thread.
public struct PhoneCouncil: Codable, Sendable, Hashable {
    public var stage: String
    public var startedAt: String
    /// Only from round 3, which loops back through Measuring and Attacks.
    public var round: Double?
    /// Finish now was pressed: the chair decides on what there is.
    public var finishing: Bool
    /// Finish now would do something: before the chair, not yet pressed.
    public var canFinish: Bool
    public var models: [Model]

    public struct Model: Codable, Sendable, Hashable {
        public var name: String
        /// The runner's own short line ("Grok running Evidence 1").
        public var status: String
        public var active: Bool
        /// Dropped out, ran short or gave no reply.
        public var out: Bool

        public init(name: String, status: String, active: Bool = false, out: Bool = false) {
            self.name = name
            self.status = status
            self.active = active
            self.out = out
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? ""
            status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? ""
            active = (try? c.decodeIfPresent(Bool.self, forKey: .active)) ?? false
            out = (try? c.decodeIfPresent(Bool.self, forKey: .out)) ?? false
        }
    }

    public init(stage: String, startedAt: String, round: Double? = nil, finishing: Bool = false, canFinish: Bool = false, models: [Model] = []) {
        self.stage = stage
        self.startedAt = startedAt
        self.round = round
        self.finishing = finishing
        self.canFinish = canFinish
        self.models = models
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        stage = (try? c.decodeIfPresent(String.self, forKey: .stage)) ?? ""
        startedAt = (try? c.decodeIfPresent(String.self, forKey: .startedAt)) ?? ""
        round = try? c.decodeIfPresent(Double.self, forKey: .round)
        finishing = (try? c.decodeIfPresent(Bool.self, forKey: .finishing)) ?? false
        canFinish = (try? c.decodeIfPresent(Bool.self, forKey: .canFinish)) ?? false
        models = ((try? c.decodeIfPresent(LossyList<Model>.self, forKey: .models))?.elements) ?? []
    }

    public enum Mark: Sendable, Hashable { case done, now, ahead }

    public enum Press: Sendable, Hashable {
        case finish, stop

        /// The message it sends, as typing it would.
        public var command: String { self == .finish ? "/council finish" : "/council stop" }
    }

    public static let stages: [(key: String, label: String)] = [
        ("alone", "Alone"), ("measuring", "Measuring"), ("attacks", "Attacks"), ("chair", "Chair"),
    ]
    public static let finishTip = "Stop what's still working and have the chair decide on what there is so far."
    public static let stopTip = "End the council now, with no answer."

    /// Each stage's mark, in `stages` order: a stage this build doesn't know lights none.
    public var marks: [Mark] {
        let at = Self.stages.firstIndex { $0.key == stage }
        return Self.stages.indices.map { i in
            guard let at else { return .ahead }
            return i < at ? .done : i == at ? .now : .ahead
        }
    }

    public func label(_ i: Int) -> String {
        let (key, label) = Self.stages[i]
        if key == "attacks", let round, round >= 3 { return "\(label) (round \(Int(round)))" }
        return label
    }

    /// "16 min so far".
    public func soFar(now: Date) -> String {
        guard let start = ISODate.parse(startedAt) else { return "" }
        let mins = max(1, Int(max(0, now.timeIntervalSince(start)) / 60))
        return mins < 60 ? "\(mins) min so far" : "\(mins / 60) h \(mins % 60) min so far"
    }

    /// What the bar says of a press the runner hasn't shown yet, or of
    /// Finish now once it has.
    public func pendingWords(_ pressed: Press?) -> String? {
        switch pressed {
        case .stop: "Stopping…"
        case .finish: "Finishing early…"
        case nil: finishing ? "Finishing early" : nil
        }
    }

    /// A press stands until the row shows it took: Finish now once the
    /// runner says it's finishing, Stop once the council is gone.
    public static func taken(_ pressed: Press, by council: PhoneCouncil?) -> Bool {
        guard let council else { return true }
        return pressed == .finish && council.finishing
    }
}
