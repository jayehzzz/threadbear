import Foundation

/// phone:waiting (backend API 57): a message sent from the phone that the
/// thread's runner hasn't applied yet. With the Mac asleep they wait in
/// Convex, several of them if Mike keeps going, and each can be cancelled
/// until the runner takes it.
public struct WaitingSend: Codable, Sendable, Hashable, Identifiable {
    public var id: String { commandId }
    public var commandId: String
    /// `pending` (can still be cancelled) or `taken` (on its way).
    public var state: CommandState
    public var text: String
    public var photos: Int
    /// Videos queued with this send (backend API 114), absent when none.
    public var videos: Int?
    /// Milliseconds since 1970, as Convex has it.
    public var createdAt: Double

    public init(commandId: String, state: CommandState, text: String, photos: Int = 0, videos: Int? = nil, createdAt: Double) {
        self.commandId = commandId
        self.state = state
        self.text = text
        self.photos = photos
        self.videos = videos
        self.createdAt = createdAt
    }

    public var canCancel: Bool { state == .pending }
}

public enum WaitingSends {
    /// The ones to show under the transcript, oldest first. A taken one
    /// stays until its message is in the transcript, then drops out, so it
    /// neither vanishes for a moment in between nor shows twice. Its copy is
    /// a message from the phone with exactly its words (as the mirror writes
    /// them) recorded no earlier than it was sent, so an earlier "yes" never
    /// hides a new one, whatever order things load in. Each message stands
    /// for one send, the oldest first. A copy the mirror changed (cut short,
    /// a secret scrubbed) never matches; the caller drops a finished one
    /// after a while for that.
    public static func shown(_ waiting: [WaitingSend], messages: [PhoneMessage]) -> [WaitingSend] {
        var arrived = messages.filter { $0.role == .user && $0.origin == "phone" }
        return waiting.sorted { $0.createdAt < $1.createdAt }.filter { send in
            guard send.state == .taken else { return true }
            // A few seconds' slack for the runner's clock against Convex's.
            let sentAt = Date(timeIntervalSince1970: send.createdAt / 1000).addingTimeInterval(-5)
            let words = mirrored(send)
            guard let i = arrived.firstIndex(where: { $0.at >= sentAt && landed(send, words: words, as: $0.text) }) else { return true }
            arrived.remove(at: i)
            return false
        }
    }

    /// Whether `text` is the transcript's copy of `send`. Its videos are the
    /// runner's: each `[Video N]` (or the "[1 video]" line) becomes the saved
    /// file's backticked path there (media.ts placeVideoPaths), so a video
    /// send is matched on its words around them and one path a video.
    static func landed(_ send: WaitingSend, words: String, as text: String) -> Bool {
        let videos = send.videos ?? 0
        guard videos > 0 else { return text == words }
        // Paths his own words already had (a file named in the message) aren't videos.
        func paths(_ s: String) -> Int { s.matches(of: /`[^`\n]*\.(?:mp4|mov)`/).count }
        return paths(text) == paths(words) + videos && wordsAround(text) == wordsAround(words)
    }

    private static func wordsAround(_ text: String) -> String {
        text.replacing(/`[^`\n]*\.(?:mp4|mov)`/, with: " ")
            .replacing(/\[Video \d{1,3}\]|\[\d+ videos?\]/, with: " ")
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
    }

    /// The send's words as the transcript will have them: photos its
    /// [Picture N] markers don't place (and videos its [Video N] markers don't
    /// place) become a line (sync.ts toMessageDoc).
    public static func mirrored(_ send: WaitingSend) -> String {
        var notes: [String] = []
        let photoCount = InlinePictures.unplaced(send.text, count: send.photos)
        if photoCount > 0 { notes.append(photoCount == 1 ? "[1 picture]" : "[\(photoCount) pictures]") }
        let videoCount = InlinePictures.unplacedVideos(send.text, count: send.videos ?? 0)
        if videoCount > 0 { notes.append(videoCount == 1 ? "[1 video]" : "[\(videoCount) videos]") }
        guard !notes.isEmpty else { return send.text }
        let note = notes.joined(separator: " ")
        return send.text.isEmpty ? note : "\(send.text)\n\n\(note)"
    }

    /// The grey line under a waiting message.
    public static func note(_ send: WaitingSend, offlineRunner: String?) -> String {
        if send.state == .pending, let offlineRunner { return "\(offlineRunner) is offline, sends when it's back" }
        return "Sending…"
    }

    /// The thread's runner by name while it's offline, nil while it's up (or
    /// unknown, which says nothing either way).
    public static func offlineRunner(_ runnerId: String, in runners: [PhoneRunner], at now: Date) -> String? {
        guard let runner = runners.first(where: { $0.runnerId == runnerId }), !runner.isOnline(at: now) else { return nil }
        return runner.name
    }
}
