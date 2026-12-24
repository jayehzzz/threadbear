import Foundation

/// What the app needs from Threadbear's Convex mirror (convex/phone.ts).
/// Reads are live; writes are commands the owning runner picks up and
/// applies, each returning a command id the app can watch.
public extension Backend {
    func designReviews(threadId: String, reviewId: String?) async throws -> String {
        throw TransportError.server("Reviews are unavailable on this backend.")
    }
    func respondReview(threadId: String, review: PhoneDesignReview, draft: DesignReviewDraft) async throws -> String {
        throw TransportError.server("Reviews are unavailable on this backend.")
    }
    func reviewImages(threadId: String, sources: [String]) -> AsyncThrowingStream<[MessageImage], Error> {
        AsyncThrowingStream { $0.finish() }
    }
    func runnersSnapshot() async throws -> [PhoneRunner] {
        var iterator = runners().makeAsyncIterator()
        return try await iterator.next() ?? []
    }
    func send(threadId: String, text: String) async throws -> String {
        try await send(threadId: threadId, text: text, answers: [])
    }

    func send(threadId: String, text: String, answers: [AskAnswer]) async throws -> String {
        try await send(threadId: threadId, text: text, answers: answers, images: [])
    }

    func send(threadId: String, text: String, answers: [AskAnswer], images: [String], videos: [PhoneVideoUpload]) async throws -> String {
        try await send(threadId: threadId, text: text, answers: answers, images: images)
    }

    func uploadBytes(_ data: Data, contentType: String) async throws -> String {
        try await uploadPhoto(data)
    }

    func create(text: String, runnerId: String?, cwd: String?) async throws -> String {
        try await create(text: text, runnerId: runnerId, cwd: cwd, images: [])
    }

    func carryOn(threadId: String, index: Int, text: String) async throws -> String {
        throw TransportError.server("Starting a follow-up in a new thread is unavailable on this backend.")
    }

    func create(text: String, runnerId: String?, cwd: String?, images: [String]) async throws -> String {
        try await create(text: text, runnerId: runnerId, cwd: cwd, images: images, settings: NewThreadSettings())
    }

    func create(text: String, runnerId: String?, cwd: String?, images: [String], videos: [PhoneVideoUpload], settings: NewThreadSettings) async throws -> String {
        try await create(text: text, runnerId: runnerId, cwd: cwd, images: images, settings: settings)
    }

    func starredModels() -> AsyncThrowingStream<StarredModelsSnapshot?, Error> {
        AsyncThrowingStream { $0.finish() }
    }

    func setStarredModels(_ models: [String], onlyIfUnset: Bool = false) async throws -> StarredModelsSnapshot {
        StarredModelsSnapshot(models: models, rev: 1)
    }

    func userPrefs() -> AsyncThrowingStream<UserPrefsSnapshot?, Error> {
        AsyncThrowingStream { $0.finish() }
    }

    func allTasks(runnerId: String) -> AsyncThrowingStream<[PhoneTask], Error> {
        AsyncThrowingStream { $0.finish() }
    }

    func taskActivity(runnerId: String, taskId: String) -> AsyncThrowingStream<PhoneActivityPage, Error> {
        AsyncThrowingStream { $0.finish() }
    }

    func createTask(runnerId: String, title: String, projectIds: [String], details: String?, threadId: String?) async throws -> PhoneTask {
        throw TransportError.server("Tasks are unavailable on this backend.")
    }

    /// A task with only a title, as the Tasks sheet saves one.
    func createTask(runnerId: String, title: String, projectIds: [String]) async throws -> PhoneTask {
        try await createTask(runnerId: runnerId, title: title, projectIds: projectIds, details: nil, threadId: nil)
    }

    func commentTask(runnerId: String, taskId: String, body: String) async throws {
        throw TransportError.server("Tasks are unavailable on this backend.")
    }

    func projectTasks(runnerId: String, projectId: String) -> AsyncThrowingStream<[PhoneTask], Error> {
        AsyncThrowingStream { $0.finish() }
    }

    func projectDetail(runnerId: String, projectId: String) -> AsyncThrowingStream<PhoneProjectDetail?, Error> {
        AsyncThrowingStream { $0.finish() }
    }

    func setTaskState(runnerId: String, taskId: String, rev: Int, done: Bool) async throws -> Int? {
        nil
    }

    func updateTask(runnerId: String, taskId: String, rev: Int, edits: [TaskEdit]) async throws -> Int? {
        throw TransportError.server("Changing tasks needs a newer Threadbear on your Mac.")
    }

    func setUserPrefs(_ patch: UserPrefsPatch, onlyIfUnset: Bool = false) async throws -> UserPrefsSnapshot {
        UserPrefsSnapshot(recentSlash: patch.recentSlash, lastPicker: patch.lastPicker, accent: patch.accent, dictationWords: patch.dictationWords, revs: [:])
    }

    func artifactAccessRequests() -> AsyncThrowingStream<[ArtifactAccessRequest], Error> {
        AsyncThrowingStream { $0.finish() }
    }

    func resolveArtifactAccessRequest(id: String, makePublic: Bool, expectedUpdatedAt: Double?) async throws -> ArtifactAccessResolveOutcome {
        ArtifactAccessResolveOutcome(ok: true, visibility: makePublic ? "public" : nil, changed: true)
    }
}

public protocol Backend: Sendable {
    func designReviews(threadId: String, reviewId: String?) async throws -> String
    func respondReview(threadId: String, review: PhoneDesignReview, draft: DesignReviewDraft) async throws -> String
    func reviewImages(threadId: String, sources: [String]) -> AsyncThrowingStream<[MessageImage], Error>
    func me() async throws -> PhoneIdentity
    func runners() -> AsyncThrowingStream<[PhoneRunner], Error>
    /// One-shot read of `phone:runners` used by ConnectionWatchdog to verify
    /// whether a silent WebSocket is stalled or the Macs are genuinely asleep.
    func runnersSnapshot() async throws -> [PhoneRunner]
    /// Every runner's projects (not archived ones), with their icons from
    /// backend API 5, so a row can show its project the way the Mac does.
    func projects() -> AsyncThrowingStream<[PhoneProject], Error>
    func threads(_ view: ThreadsView) -> AsyncThrowingStream<[PhoneThread], Error>
    /// The inbox, read whole once and then only the rows written since
    /// (backend API 43), so a phone left open doesn't read the whole list for
    /// every row a runner writes.
    func inboxChanges() -> AsyncThrowingStream<[PhoneThread], Error>
    /// Archived threads with these words in their title or last reply
    /// (backend API 16), for the search to find ones older than the den's
    /// newest 100. Once, not live: it runs again as the words change.
    /// `everywhere` (API 74): threads in any list, by their search words
    /// or a word in any message as well.
    func search(_ text: String, everywhere: Bool) async throws -> [PhoneThread]
    /// Every runner's schedules whole, for a backend older than API 45.
    func schedules() -> AsyncThrowingStream<[PhoneSchedule], Error>
    /// The active schedules, for the inbox's Hibernating section: which
    /// threads have booked themselves a message for later (backend API 45,
    /// phone:wakes). Only id, threadId and nextRunAt are filled in.
    func wakes() -> AsyncThrowingStream<[PhoneSchedule], Error>
    /// How many threads are hibernating and archived (backend API 16), for
    /// the folded headings, so those lists needn't be loaded.
    func counts() -> AsyncThrowingStream<PhoneCounts, Error>
    /// Nil once the thread's gone from the mirror.
    func thread(_ threadId: String) -> AsyncThrowingStream<ThreadDetail?, Error>
    func command(_ commandId: String) -> AsyncThrowingStream<CommandStatus?, Error>
    /// The thread's messages from the phone its runner hasn't applied yet,
    /// oldest first, live (backend API 57).
    func waiting(_ threadId: String) -> AsyncThrowingStream<[WaitingSend], Error>
    /// Takes back a waiting message (backend API 57) or a question for a
    /// task's librarian (API 177). False once the runner has taken it, too
    /// late to stop.
    func cancel(_ commandId: String) async throws -> Bool
    func connectionStates() -> AsyncStream<Bool>

    /// `answers` (backend API 14): the open card's asks the message answers.
    /// `images` (backend API 18): storage ids from `uploadPhoto`.
    /// `videos` (backend API 114): compressed or chunked videos from `uploadBytes`.
    func send(threadId: String, text: String, answers: [AskAnswer], images: [String]) async throws -> String
    func send(threadId: String, text: String, answers: [AskAnswer], images: [String], videos: [PhoneVideoUpload]) async throws -> String
    /// Puts a JPEG in file storage on its way to the runner (backend API 18), and returns its
    /// storage id. The backend deletes it once the runner has its copy.
    func uploadPhoto(_ jpeg: Data) async throws -> String
    /// Puts a photo, video, or video chunk in file storage with the given Content-Type (backend API 114).
    func uploadBytes(_ data: Data, contentType: String) async throws -> String
    /// Takes back a photo that was uploaded and then never sent (backend API 25).
    func discardPhoto(_ storageId: String) async throws
    func respond(threadId: String, approvalId: String, decision: ApprovalOption) async throws -> String
    /// Presses a reply button (backend API 59): queues it for the thread's
    /// runner, which presses it once however many times it's asked.
    func press(threadId: String, buttonId: String) async throws -> String
    /// Asks the thread's runner for the slash commands it can run (backend
    /// API 62). The list comes back as the command's `commands`.
    func slashCommands(threadId: String) async throws -> String
    /// Asks the thread's runner what these PRs are (backend API 175). They come
    /// back as the command's `prs`. Nil when that runner can't say now.
    func prStates(threadId: String, urls: [String]) async throws -> String?
    /// Stop (backend API 69): ends the thread's running turn, as Stop on
    /// the Mac does, through an `interrupt` command for its runner.
    func interrupt(threadId: String) async throws -> String
    /// Answers keyed by question text, several choices joined with ", ",
    /// as the Mac app sends them. `summary` goes in the transcript.
    func answer(threadId: String, approvalId: String, answers: [String: String], summary: String) async throws -> String
    /// A secret card's answer (backend API 35): the value sealed to the
    /// runner's key (SecretSeal), or a decline. The backend only ever sees
    /// the sealed form.
    func secret(threadId: String, approvalId: String, answer: SecretAnswer) async throws -> String
    func update(threadId: String, change: ThreadChange) async throws -> String
    /// Shares the thread by link, stops sharing it, or gives it a new link
    /// (backend API 8, phone:share), through a `share` command its runner applies.
    func share(threadId: String, request: ShareRequest) async throws -> String
    /// `settings` (backend API 20 for an effort): the model and effort it starts on.
    func create(text: String, runnerId: String?, cwd: String?, images: [String], settings: NewThreadSettings) async throws -> String
    func create(text: String, runnerId: String?, cwd: String?, images: [String], videos: [PhoneVideoUpload], settings: NewThreadSettings) async throws -> String
    /// Starts done card follow-up `index` (its words `text`, which must still
    /// be that row) in a new thread of its own, on the thread's runner, login
    /// and folder, pointing back at it (`phone:carryOn`, backend API 166,
    /// `BackendCompatibility.carryOnAPIVersion`). The command's result names
    /// the new thread; the thread itself stays as it is.
    func carryOn(threadId: String, index: Int, text: String) async throws -> String
    /// Every runner's logins with the models they offer (backend API 20), for the new thread pickers.
    func accounts() -> AsyncThrowingStream<[PhoneAccount], Error>
    /// The newest `limit` messages of a thread, tool lines included, live
    /// (backend API 2). Reads Convex alone, so it works while the Mac sleeps;
    /// more history is a bigger limit. `notes` asks for the login notes
    /// too (role `note`), of a backend that has them (API 79): an older one
    /// refuses an argument it doesn't know.
    func messages(_ threadId: String, limit: Int, notes: Bool) -> AsyncThrowingStream<MessagePage, Error>
    /// API 2: up to `limit` messages and tool lines before `beforeSeq`, once,
    /// for scrolling back past what the live page holds (MessageHistory).
    func olderMessages(_ threadId: String, beforeSeq: Int, limit: Int, notes: Bool) async throws -> MessagePage
    /// API 37: a thread's pictures from `from` on, live. It re-runs only when
    /// a picture row changes, so it covers rows read once (MessageHistory).
    func images(_ threadId: String, from: Int) -> AsyncThrowingStream<[MessageImage], Error>
    /// For a backend before API 2: asks the runner for up to 50 text messages older than `beforeSeq`;
    /// they turn up in `thread(_:)` once it has written them.
    func loadEarlier(threadId: String, beforeSeq: Int) async throws -> String
    /// pushKey (backend API 4): base64 of this phone's relay key (PushKeyStore).
    func registerDevice(apnsToken: String, environment: String, pushKey: String?) async throws
    /// Backend API 3: when this phone (by its APNs token) is notified.
    func setNotifications(apnsToken: String, notify: NotifyMode) async throws
    /// This phone has `threadId` open on screen (`open`), or has left it: no
    /// push for that thread comes to this phone while it's open. Sent again
    /// every 30 s while it stays open; the backend stops counting it after
    /// 90 s without one. A backend without it refuses, and pushes come as before.
    func setViewing(apnsToken: String, threadId: String, open: Bool) async throws
    /// Puts the runners in this order (backend API 57): new threads start on
    /// the first one online, and runners() lists them so.
    func setRunnerOrder(_ runnerIds: [String]) async throws
    /// Models starred in the model picker (backend API 116), live.
    /// Nil until first saved so a phone with local favourites can seed once.
    func starredModels() -> AsyncThrowingStream<StarredModelsSnapshot?, Error>
    /// Saves starred model keys ("<provider>:<id>", backend API 116).
    func setStarredModels(_ models: [String], onlyIfUnset: Bool) async throws -> StarredModelsSnapshot
    /// Cross-device user preferences (backend API 118), live. Nil until any field is saved.
    func userPrefs() -> AsyncThrowingStream<UserPrefsSnapshot?, Error>
    /// Patches cross-device user preferences (backend API 118).
    func setUserPrefs(_ patch: UserPrefsPatch, onlyIfUnset: Bool) async throws -> UserPrefsSnapshot
    func allTasks(runnerId: String) -> AsyncThrowingStream<[PhoneTask], Error>
    func taskActivity(runnerId: String, taskId: String) -> AsyncThrowingStream<PhoneActivityPage, Error>
    /// Adds a task to the runner's Backlog (`phone:createTask`). `details` and
    /// `threadId` (the thread a Done card follow-up was saved from) need backend
    /// API 147 (`BackendCompatibility.saveFollowUpAPIVersion`): an older one
    /// refuses the call, so they're only sent from 147.
    func createTask(runnerId: String, title: String, projectIds: [String], details: String?, threadId: String?) async throws -> PhoneTask
    /// The New task box's save: its chips and the fields left on automatic for
    /// the runner to fill in (`autoFields`, `list`, `priority`, `due`, `kind`
    /// need backend API 153, `BackendCompatibility.taskAutoFillAPIVersion`).
    func createTask(runnerId: String, task: NewTask) async throws -> PhoneTask
    func commentTask(runnerId: String, taskId: String, body: String) async throws
    /// A project's tasks and open questions, live (`phone:projectTasks`, API 124).
    func projectTasks(runnerId: String, projectId: String) -> AsyncThrowingStream<[PhoneTask], Error>
    /// A project's State, live (`phone:project`).
    func projectDetail(runnerId: String, projectId: String) -> AsyncThrowingStream<PhoneProjectDetail?, Error>
    /// Ticks a task off or opens it again from the rev the sheet showed: the new
    /// rev, or nil when it changed meanwhile (`phone:setTaskState`).
    func setTaskState(runnerId: String, taskId: String, rev: Int, done: Bool) async throws -> Int?
    /// Changes a task's fields from the rev the page showed (`phone:updateTask`,
    /// backend API 155, `BackendCompatibility.taskEditAPIVersion`): the new rev,
    /// or nil when it changed meanwhile.
    func updateTask(runnerId: String, taskId: String, rev: Int, edits: [TaskEdit]) async throws -> Int?
    /// Asks a task's librarian, or tells it what to change (`phone:askTask`,
    /// backend API 177). The answer comes back as the command's `librarian`.
    func askTask(runnerId: String, taskId: String, question: LibrarianTalk.Question) async throws -> String
    /// Makes one of its buttons' changes, or an Undo's, as they came
    /// (`phone:applyTaskChanges`). What undoes it comes back the same way.
    func applyTaskChanges(runnerId: String, changes: JSONValue, undo: Bool) async throws -> String
    /// Pending visitor requests to view private hosted HTML pages (API 129), live.
    func artifactAccessRequests() -> AsyncThrowingStream<[ArtifactAccessRequest], Error>
    /// Answers a pending access request (API 129).
    func resolveArtifactAccessRequest(id: String, makePublic: Bool, expectedUpdatedAt: Double?) async throws -> ArtifactAccessResolveOutcome
}

/// The real backend: convex/phone.ts, called with the phone token.
public final class ConvexBackend: Backend, @unchecked Sendable {
    private let transport: any ConvexTransport
    private let token: String
    private let post: MediaPost
    private let queryHTTP: HTTPQuery?

    /// POSTs a photo's bytes to an upload URL and returns the response body.
    public typealias PhotoPost = @Sendable (URL, Data) async throws -> Data
    /// POSTs bytes with a Content-Type header to an upload URL and returns the response body.
    public typealias MediaPost = @Sendable (URL, Data, String) async throws -> Data
    /// Runs an uncached Convex HTTP `/api/query` request and returns the unwrapped `value` JSON.
    public typealias HTTPQuery = @Sendable (String, [String: JSONValue]) async throws -> Data

    public init(transport: any ConvexTransport, token: String, post: @escaping PhotoPost) {
        self.transport = transport
        self.token = token
        self.post = { url, data, _ in try await post(url, data) }
        self.queryHTTP = nil
    }

    public init(transport: any ConvexTransport, token: String,
                postMedia: @escaping MediaPost = ConvexBackend.urlSessionPostMedia,
                queryHTTP: HTTPQuery? = nil) {
        self.transport = transport
        self.token = token
        self.post = postMedia
        self.queryHTTP = queryHTTP
    }

    public static let urlSessionPost: PhotoPost = { url, jpeg in
        try await urlSessionPostMedia(url, jpeg, "image/jpeg")
    }

    public static let urlSessionPostMedia: MediaPost = { url, bytes, contentType in
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        let (data, response) = try await URLSession.shared.upload(for: request, from: bytes)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            let label = contentType.hasPrefix("image/") ? "photo" : "video"
            throw TransportError.server("Couldn't upload the \(label).")
        }
        return data
    }

    /// Uncached HTTP `POST /api/query` directly to Convex, bypassing `MobileConvexClient`'s
    /// local subscription cache so liveness probes always perform a real server round trip.
    public static func urlSessionQuery(deploymentURL: URL, timeout: TimeInterval = ConnectionWatchdog.probeTimeout) -> HTTPQuery {
        let endpoint = deploymentURL.appendingPathComponent("api/query")
        return { name, args in
            var request = URLRequest(url: endpoint)
            request.httpMethod = "POST"
            request.timeoutInterval = timeout
            request.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            let body: JSONValue = .object(["path": .string(name), "args": .object(args), "format": .string("json")])
            request.httpBody = Data(body.jsonString.utf8)
            let data: Data
            let response: URLResponse
            do {
                (data, response) = try await URLSession.shared.data(for: request)
            } catch {
                throw TransportError.network(error.localizedDescription)
            }
            guard let http = response as? HTTPURLResponse else {
                throw TransportError.network("Server returned an unexpected status.")
            }
            return try Self.unwrapHTTPQuery(data, statusCode: http.statusCode)
        }
    }

    /// Parses Convex's `/api/query` JSON envelope (`{"status":"success","value":...}` or `{"status":"error",...}`).
    /// Accepts HTTP 200 and Convex's HTTP 560 function-error status.
    static func unwrapHTTPQuery(_ data: Data, statusCode: Int = 200) throws -> Data {
        guard statusCode == 200 || statusCode == 560 else {
            throw TransportError.network("Server returned HTTP \(statusCode).")
        }
        let envelope: JSONValue
        do {
            envelope = try JSONValue.decode(data)
        } catch {
            throw TransportError.server("Couldn't read the server's answer: \(error)")
        }
        switch envelope["status"]?.string {
        case "success":
            guard let value = envelope["value"] else {
                throw TransportError.server("Couldn't read the server's answer: missing value")
            }
            return Data(value.jsonString.utf8)
        case "error":
            if let errData = envelope["errorData"] {
                let message = errData["message"]?.string ?? envelope["errorMessage"]?.string ?? "Server error"
                switch errData["kind"]?.string {
                case "auth": throw TransportError.unauthorized(message)
                case "notFound": throw TransportError.notFound(message)
                default: throw TransportError.server(message)
                }
            }
            throw TransportError.server(envelope["errorMessage"]?.string ?? "Server error")
        default:
            throw TransportError.server("Couldn't read the server's answer.")
        }
    }

    public convenience init(deploymentURL: URL, token: String) {
        self.init(transport: ConvexMobileTransport(deploymentURL: deploymentURL),
                  token: token,
                  queryHTTP: Self.urlSessionQuery(deploymentURL: deploymentURL))
    }

    private func args(_ extra: [String: JSONValue] = [:]) -> [String: JSONValue] {
        extra.merging(["token": .string(token)]) { $1 }
    }

    private static func decode<T: Decodable>(_ type: T.Type, _ data: Data) throws -> T {
        do {
            // Every list the backend answers (threads, projects, schedules,
            // accounts...) is read item by item, so one row this build
            // can't read is skipped rather than failing the whole answer.
            if let list = T.self as? LossyListDecodable.Type, let value = try list.decodeLossily(data) as? T { return value }
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw TransportError.server("Couldn't read the server's answer: \(error)")
        }
    }

    /// A live query. For one that can say "not found" (`missing`), that
    /// error becomes the value instead, and the stream ends.
    private func live<T: Decodable & Sendable>(_ name: String, _ extra: [String: JSONValue], as: T.Type,
                                               missing: T? = nil) -> AsyncThrowingStream<T, Error> {
        let raw = transport.subscribe(name, args(extra))
        return AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    for try await data in raw { continuation.yield(try Self.decode(T.self, data)) }
                    continuation.finish()
                } catch TransportError.notFound(let message) {
                    if let missing { continuation.yield(missing); continuation.finish() } else {
                        continuation.finish(throwing: TransportError.notFound(message))
                    }
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private func command(_ name: String, _ extra: [String: JSONValue]) async throws -> String {
        let data = try await transport.mutation(name, args(extra))
        // The mutation answers the command id as a bare string.
        return try Self.decode(String.self, data)
    }

    public func designReviews(threadId: String, reviewId: String?) async throws -> String {
        var extra: [String: JSONValue] = ["threadId": .string(threadId)]
        if let reviewId { extra["reviewId"] = .string(reviewId) }
        return try await command("phone:designReviews", extra)
    }

    public func respondReview(threadId: String, review: PhoneDesignReview, draft: DesignReviewDraft) async throws -> String {
        try await command("phone:respondReview", ["threadId": .string(threadId), "reviewId": .string(review.id),
            "revision": .number(review.revision), "draft": draft.arguments])
    }

    public func reviewImages(threadId: String, sources: [String]) -> AsyncThrowingStream<[MessageImage], Error> {
        live("phone:reviewImages", ["threadId": .string(threadId), "sources": .array(sources.map(JSONValue.string))], as: [MessageImage].self)
    }

    public func me() async throws -> PhoneIdentity {
        try Self.decode(PhoneIdentity.self, try await transport.query("phone:me", args()))
    }

    public func runners() -> AsyncThrowingStream<[PhoneRunner], Error> {
        live("phone:runners", [:], as: [PhoneRunner].self)
    }

    public func runnersSnapshot() async throws -> [PhoneRunner] {
        let data = if let queryHTTP {
            try await queryHTTP("phone:runners", args())
        } else {
            try await transport.query("phone:runners", args())
        }
        return try Self.decode([PhoneRunner].self, data)
    }

    public func projects() -> AsyncThrowingStream<[PhoneProject], Error> {
        live("phone:projects", [:], as: [PhoneProject].self)
    }

    public func threads(_ view: ThreadsView) -> AsyncThrowingStream<[PhoneThread], Error> {
        live("phone:threads", ["view": .string(view.rawValue)], as: [PhoneThread].self)
    }

    public func inboxChanges() -> AsyncThrowingStream<[PhoneThread], Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    let first = try Self.decode(ThreadsAtAnswer.self, try await transport.query("phone:threadsAt", args(["view": .string(ThreadsView.inbox.rawValue)])))
                    var list = InboxChanges(rows: first.rows, at: first.at)
                    continuation.yield(list.rows)
                    // Each answer can move where to ask from, which is a new
                    // subscription; the loop ends when the task is cancelled.
                    while !Task.isCancelled {
                        let since = list.since
                        var reload = false
                        for try await data in transport.subscribe("phone:threadsSince", args(["since": .number(since)])) {
                            let answer = try Self.decode(ThreadsSinceAnswer.self, data)
                            if answer.more == true {
                                reload = true
                                break
                            }
                            list.merge(answer)
                            continuation.yield(list.rows)
                            if list.since != since { break }
                        }
                        if reload {
                            // After the margin: loading now would ask from before
                            // the same burst and hear `more` again, over and over.
                            try await Task.sleep(for: .milliseconds(Int(InboxChanges.marginMs) + 1000))
                            let again = try Self.decode(ThreadsAtAnswer.self, try await transport.query("phone:threadsAt", args(["view": .string(ThreadsView.inbox.rawValue)])))
                            list = InboxChanges(rows: again.rows, at: again.at)
                            continuation.yield(list.rows)
                        } else if list.since == since, !Task.isCancelled {
                            // The subscription ended with nothing new (a test
                            // transport); nothing more will come.
                            break
                        }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    public func search(_ text: String, everywhere: Bool) async throws -> [PhoneThread] {
        // Only when asked: an older backend's validator refuses the argument.
        var fields: [String: JSONValue] = ["text": .string(text)]
        if everywhere { fields["everywhere"] = .bool(true) }
        return try Self.decode([PhoneThread].self, try await transport.query("phone:search", args(fields)))
    }

    public func schedules() -> AsyncThrowingStream<[PhoneSchedule], Error> {
        live("phone:schedules", [:], as: [PhoneSchedule].self)
    }

    /// A small row per active schedule (scheduleWakes), which a claim or a run
    /// only rewrites when its next time changes. phone:schedules reads every
    /// schedule's whole message, about 200 KB, and re-runs on every claim and
    /// run: kept open by every phone, it was 8% of the project's Database I/O.
    public func wakes() -> AsyncThrowingStream<[PhoneSchedule], Error> {
        let rows = live("phone:wakes", [:], as: [ScheduleWake].self)
        return AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    for try await list in rows {
                        continuation.yield(list.map { PhoneSchedule(id: $0.scheduleId, threadId: $0.threadId, nextRunAt: $0.nextRunAt) })
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    public func counts() -> AsyncThrowingStream<PhoneCounts, Error> {
        live("phone:counts", [:], as: PhoneCounts.self)
    }

    public func thread(_ threadId: String) -> AsyncThrowingStream<ThreadDetail?, Error> {
        live("phone:thread", ["threadId": .string(threadId)], as: ThreadDetail?.self, missing: .some(nil))
    }

    public func messages(_ threadId: String, limit: Int, notes: Bool) -> AsyncThrowingStream<MessagePage, Error> {
        live("phone:messages", ["threadId": .string(threadId), "limit": .number(Double(limit)), "tools": .bool(true)].merging(notes ? ["notes": .bool(true)] : [:]) { a, _ in a }, as: MessagePage.self)
    }

    public func olderMessages(_ threadId: String, beforeSeq: Int, limit: Int, notes: Bool) async throws -> MessagePage {
        let answer = try await transport.query("phone:messages", args(["threadId": .string(threadId), "beforeSeq": .number(Double(beforeSeq)), "limit": .number(Double(limit)), "tools": .bool(true)].merging(notes ? ["notes": .bool(true)] : [:]) { a, _ in a }))
        return try Self.decode(MessagePage.self, answer)
    }

    public func images(_ threadId: String, from: Int) -> AsyncThrowingStream<[MessageImage], Error> {
        live("phone:images", ["threadId": .string(threadId), "from": .number(Double(from))], as: [MessageImage].self)
    }

    public func command(_ commandId: String) -> AsyncThrowingStream<CommandStatus?, Error> {
        live("phone:command", ["commandId": .string(commandId)], as: CommandStatus?.self, missing: .some(nil))
    }

    public func waiting(_ threadId: String) -> AsyncThrowingStream<[WaitingSend], Error> {
        live("phone:waiting", ["threadId": .string(threadId)], as: [WaitingSend].self)
    }

    public func cancel(_ commandId: String) async throws -> Bool {
        try Self.decode(Bool.self, try await transport.mutation("phone:cancel", args(["commandId": .string(commandId)])))
    }

    public func connectionStates() -> AsyncStream<Bool> { transport.connectionStates() }

    public func uploadPhoto(_ jpeg: Data) async throws -> String {
        try await uploadBytes(jpeg, contentType: "image/jpeg")
    }

    public func uploadBytes(_ data: Data, contentType: String) async throws -> String {
        let answer = try await transport.mutation("phone:imageUploadUrl", args())
        guard let url = URL(string: try Self.decode(String.self, answer)) else {
            let label = contentType.hasPrefix("image/") ? "photo" : "video"
            throw TransportError.server("Couldn't upload the \(label).")
        }
        struct Uploaded: Decodable { var storageId: String }
        return try Self.decode(Uploaded.self, try await post(url, data, contentType)).storageId
    }

    public func discardPhoto(_ storageId: String) async throws {
        _ = try await transport.mutation("phone:discardImage", args(["storageId": .string(storageId)]))
    }

    private static func videoArgs(_ videos: [PhoneVideoUpload]) -> JSONValue {
        .array(videos.map { video in
            var obj: [String: JSONValue] = ["chunks": .array(video.chunks.map { .string($0) })]
            if let name = video.name { obj["name"] = .string(name) }
            return .object(obj)
        })
    }

    public func send(threadId: String, text: String, answers: [AskAnswer], images: [String]) async throws -> String {
        try await send(threadId: threadId, text: text, answers: answers, images: images, videos: [])
    }

    public func send(threadId: String, text: String, answers: [AskAnswer], images: [String], videos: [PhoneVideoUpload]) async throws -> String {
        var args: [String: JSONValue] = ["threadId": .string(threadId), "text": .string(text)]
        // Likewise: a backend before API 18 refuses it.
        if !images.isEmpty { args["images"] = .array(images.map { .string($0) }) }
        // Only when there are some: a backend before API 114 refuses the field.
        if !videos.isEmpty { args["videos"] = Self.videoArgs(videos) }
        // Only when there are some: a backend before API 14 refuses the field.
        if !answers.isEmpty {
            args["answers"] = .array(answers.map { .object(["action": .string($0.action), "answer": .string($0.answer)]) })
        }
        return try await command("phone:send", args)
    }

    public func press(threadId: String, buttonId: String) async throws -> String {
        try await command("phone:press", ["threadId": .string(threadId), "buttonId": .string(buttonId)])
    }

    public func slashCommands(threadId: String) async throws -> String {
        try await command("phone:slashCommands", ["threadId": .string(threadId)])
    }

    public func prStates(threadId: String, urls: [String]) async throws -> String? {
        let data = try await transport.mutation("phone:prStates", args(["threadId": .string(threadId), "urls": .array(urls.map { .string($0) })]))
        return try Self.decode(String?.self, data)
    }

    public func interrupt(threadId: String) async throws -> String {
        try await command("phone:interrupt", ["threadId": .string(threadId)])
    }

    public func respond(threadId: String, approvalId: String, decision: ApprovalOption) async throws -> String {
        try await command("phone:respond", [
            "threadId": .string(threadId), "approvalId": .string(approvalId), "decision": .string(decision.rawValue),
        ])
    }

    public func answer(threadId: String, approvalId: String, answers: [String: String], summary: String) async throws -> String {
        try await command("phone:answer", [
            "threadId": .string(threadId), "approvalId": .string(approvalId),
            "answers": .object(answers.mapValues { .string($0) }), "message": .string(summary),
        ])
    }

    public func secret(threadId: String, approvalId: String, answer: SecretAnswer) async throws -> String {
        var extra: [String: JSONValue] = ["threadId": .string(threadId), "approvalId": .string(approvalId)]
        switch answer {
        case let .sealed(sealed):
            extra["sealed"] = .object(["epk": .string(sealed.epk), "nonce": .string(sealed.nonce), "box": .string(sealed.box)])
        case .decline:
            extra["decline"] = .bool(true)
        }
        return try await command("phone:secret", extra)
    }

    public func update(threadId: String, change: ThreadChange) async throws -> String {
        try await command("phone:update", ["threadId": .string(threadId), "change": change.json])
    }

    public func share(threadId: String, request: ShareRequest) async throws -> String {
        var extra: [String: JSONValue] = ["threadId": .string(threadId), "access": .string(request.access)]
        if request == .newLink { extra["newLink"] = .bool(true) }
        return try await command("phone:share", extra)
    }

    public func accounts() -> AsyncThrowingStream<[PhoneAccount], Error> {
        live("phone:accounts", [:], as: [PhoneAccount].self)
    }

    public func create(text: String, runnerId: String?, cwd: String?, images: [String], settings: NewThreadSettings) async throws -> String {
        try await create(text: text, runnerId: runnerId, cwd: cwd, images: images, videos: [], settings: settings)
    }

    public func create(text: String, runnerId: String?, cwd: String?, images: [String], videos: [PhoneVideoUpload], settings: NewThreadSettings) async throws -> String {
        try await createThread(text: text, runnerId: runnerId, cwd: cwd, images: images, videos: videos, settings: settings, startKey: nil)
    }

    public func submitStart(_ start: TextStart, key: String) async throws -> String {
        try await createThread(text: start.message, runnerId: start.runnerId, cwd: nil, images: [], videos: [], settings: start.settings, startKey: key)
    }

    private func createThread(text: String, runnerId: String?, cwd: String?, images: [String], videos: [PhoneVideoUpload], settings: NewThreadSettings, startKey: String?) async throws -> String {
        var extra: [String: JSONValue] = ["text": .string(text)]
        if let startKey { extra["startKey"] = .string(startKey) }
        if let accountId = settings.accountId { extra["accountId"] = .string(accountId) }
        if let poolId = settings.poolId {
            extra["poolId"] = .string(poolId)
            if let provider = settings.provider { extra["provider"] = .string(provider) }
        }
        if let model = settings.model { extra["model"] = .string(model) }
        if let effort = settings.effort { extra["effort"] = .string(effort) }
        if !images.isEmpty { extra["images"] = .array(images.map { .string($0) }) }
        if !videos.isEmpty { extra["videos"] = Self.videoArgs(videos) }
        if let runnerId { extra["runnerId"] = .string(runnerId) }
        if let cwd { extra["cwd"] = .string(cwd) }
        return try await command("phone:create", extra)
    }

    public func carryOn(threadId: String, index: Int, text: String) async throws -> String {
        try await command("phone:carryOn", [
            "threadId": .string(threadId), "index": .number(Double(index)), "text": .string(text),
        ])
    }

    public func loadEarlier(threadId: String, beforeSeq: Int) async throws -> String {
        try await command("phone:loadEarlier", ["threadId": .string(threadId), "beforeSeq": .number(Double(beforeSeq))])
    }

    public func registerDevice(apnsToken: String, environment: String, pushKey: String?) async throws {
        var extra: [String: JSONValue] = ["apnsToken": .string(apnsToken), "environment": .string(environment)]
        if let pushKey { extra["pushKey"] = .string(pushKey) }
        _ = try await transport.mutation("phone:registerDevice", args(extra))
    }

    public func setNotifications(apnsToken: String, notify: NotifyMode) async throws {
        _ = try await transport.mutation("phone:setNotifications", args([
            "apnsToken": .string(apnsToken), "notify": .string(notify.rawValue),
        ]))
    }

    public func setViewing(apnsToken: String, threadId: String, open: Bool) async throws {
        _ = try await transport.mutation("phone:setViewing", args([
            "apnsToken": .string(apnsToken), "threadId": .string(threadId), "open": .bool(open),
        ]))
    }

    public func setRunnerOrder(_ runnerIds: [String]) async throws {
        _ = try await transport.mutation("phone:setRunnerOrder", args(["runnerIds": .array(runnerIds.map { .string($0) })]))
    }

    public func starredModels() -> AsyncThrowingStream<StarredModelsSnapshot?, Error> {
        live("phone:starredModels", [:], as: StarredModelsSnapshot?.self)
    }

    public func setStarredModels(_ models: [String], onlyIfUnset: Bool = false) async throws -> StarredModelsSnapshot {
        var extra: [String: JSONValue] = ["models": .array(models.map { .string($0) })]
        if onlyIfUnset { extra["onlyIfUnset"] = .bool(true) }
        let data = try await transport.mutation("phone:setStarredModels", args(extra))
        return try Self.decode(StarredModelsSnapshot.self, data)
    }

    public func userPrefs() -> AsyncThrowingStream<UserPrefsSnapshot?, Error> {
        live("phone:userPrefs", [:], as: UserPrefsSnapshot?.self)
    }

    public func allTasks(runnerId: String) -> AsyncThrowingStream<[PhoneTask], Error> {
        live("phone:allTasks", ["runnerId": .string(runnerId)], as: [PhoneTask].self)
    }

    public func taskActivity(runnerId: String, taskId: String) -> AsyncThrowingStream<PhoneActivityPage, Error> {
        live("phone:taskActivity", ["runnerId": .string(runnerId), "taskId": .string(taskId)], as: PhoneActivityPage.self)
    }

    public func createTask(runnerId: String, title: String, projectIds: [String], details: String?, threadId: String?) async throws -> PhoneTask {
        var fields: [String: JSONValue] = ["runnerId": .string(runnerId), "projectId": .string(projectIds.first ?? "unfiled"),
                                           "projectIds": .array(projectIds.map { .string($0) }), "title": .string(title)]
        if let details { fields["details"] = .string(details) }
        if let threadId { fields["threadId"] = .string(threadId) }
        let data = try await transport.mutation("phone:createTask", args(fields))
        return try Self.decode(PhoneTask.self, data)
    }

    public func createTask(runnerId: String, task: NewTask) async throws -> PhoneTask {
        var fields: [String: JSONValue] = ["runnerId": .string(runnerId), "projectId": .string(task.projectIds.first ?? "unfiled"),
                                           "projectIds": .array(task.projectIds.map { .string($0) }),
                                           "tags": .array(task.tags.map { .string($0) }), "title": .string(task.title)]
        if let details = task.details { fields["details"] = .string(details) }
        if let threadId = task.threadId { fields["threadId"] = .string(threadId) }
        if !task.autoFields.isEmpty { fields["autoFields"] = .array(task.autoFields.map { .string($0.rawValue) }) }
        if let list = task.list { fields["list"] = .string(list) }
        if let priority = task.priority { fields["priority"] = .string(priority) }
        if let due = task.due { fields["due"] = .string(due) }
        if let kind = task.kind { fields["kind"] = .string(kind) }
        let data = try await transport.mutation("phone:createTask", args(fields))
        return try Self.decode(PhoneTask.self, data)
    }

    public func commentTask(runnerId: String, taskId: String, body: String) async throws {
        _ = try await transport.mutation("phone:commentTask", args(["runnerId": .string(runnerId),
            "taskId": .string(taskId), "body": .string(body)]))
    }

    public func projectTasks(runnerId: String, projectId: String) -> AsyncThrowingStream<[PhoneTask], Error> {
        live("phone:projectTasks", ["runnerId": .string(runnerId), "projectId": .string(projectId)], as: [PhoneTask].self)
    }

    public func projectDetail(runnerId: String, projectId: String) -> AsyncThrowingStream<PhoneProjectDetail?, Error> {
        live("phone:project", ["runnerId": .string(runnerId), "id": .string(projectId)], as: PhoneProjectDetail?.self)
    }

    public func setTaskState(runnerId: String, taskId: String, rev: Int, done: Bool) async throws -> Int? {
        let data = try await transport.mutation("phone:setTaskState", args(["runnerId": .string(runnerId), "taskId": .string(taskId),
            "rev": .number(Double(rev)), "state": .string(done ? "done" : "todo")]))
        struct Answer: Decodable { var rev: Int }
        return try Self.decode(Answer?.self, data)?.rev
    }

    public func updateTask(runnerId: String, taskId: String, rev: Int, edits: [TaskEdit]) async throws -> Int? {
        let data = try await transport.mutation("phone:updateTask", args(["runnerId": .string(runnerId), "taskId": .string(taskId),
            "rev": .number(Double(rev)), "patch": .object(TaskEdits.getPatch(edits))]))
        struct Answer: Decodable { var rev: Int }
        return try Self.decode(Answer?.self, data)?.rev
    }

    public func askTask(runnerId: String, taskId: String, question: LibrarianTalk.Question) async throws -> String {
        var extra: [String: JSONValue] = ["runnerId": .string(runnerId), "taskId": .string(taskId), "text": .string(question.text)]
        if !question.turns.isEmpty {
            extra["turns"] = .array(question.turns.map { .object(["asked": .string($0.asked), "said": .string($0.said)]) })
        }
        return try await command("phone:askTask", extra)
    }

    public func applyTaskChanges(runnerId: String, changes: JSONValue, undo: Bool) async throws -> String {
        var extra: [String: JSONValue] = ["runnerId": .string(runnerId), "changes": changes]
        if undo { extra["undo"] = .bool(true) }
        return try await command("phone:applyTaskChanges", extra)
    }

    public func setUserPrefs(_ patch: UserPrefsPatch, onlyIfUnset: Bool = false) async throws -> UserPrefsSnapshot {
        var extra: [String: JSONValue] = ["patch": patch.toJSONValue()]
        if onlyIfUnset { extra["onlyIfUnset"] = .bool(true) }
        let data = try await transport.mutation("phone:setUserPrefs", args(extra))
        return try Self.decode(UserPrefsSnapshot.self, data)
    }

    public func artifactAccessRequests() -> AsyncThrowingStream<[ArtifactAccessRequest], Error> {
        live("phone:artifactAccessRequests", [:], as: [ArtifactAccessRequest].self)
    }

    public func resolveArtifactAccessRequest(id: String, makePublic: Bool, expectedUpdatedAt: Double?) async throws -> ArtifactAccessResolveOutcome {
        var extra: [String: JSONValue] = [
            "id": .string(id),
            "action": .string(makePublic ? "makePublic" : "ignore"),
        ]
        if makePublic, let expectedUpdatedAt {
            extra["expectedUpdatedAt"] = .number(expectedUpdatedAt)
        }
        let data = try await transport.mutation("phone:resolveArtifactAccessRequest", args(extra))
        return try Self.decode(ArtifactAccessResolveOutcome.self, data)
    }
}

/// The answers map for a question card, as the Mac app builds it
/// (Cells.swift): chosen labels per question, joined with ", "; typed text
/// replaces a single choice on the last question and is added to a
/// multiple one.
public enum Answers {
    public static func build(_ questions: [Question], chosen: [Int: Set<String>], typed: String) -> [String: String] {
        var answers: [String: String] = [:]
        let typed = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        let last = questions.count - 1
        for (index, question) in questions.enumerated() {
            var parts = question.options.map(\.label).filter { chosen[index]?.contains($0) == true }
            if !typed.isEmpty, index == last {
                if question.multiSelect { parts.append(typed) } else { parts = [typed] }
            }
            if !parts.isEmpty { answers[question.question] = parts.joined(separator: ", ") }
        }
        return answers
    }

    /// One line for the transcript: "Which database? Convex · Tests? Yes".
    public static func summary(_ questions: [Question], answers: [String: String]) -> String {
        questions.compactMap { q in answers[q.question].map { questions.count == 1 ? $0 : "\(q.header ?? q.question) \($0)" } }
            .joined(separator: " · ")
    }
}

/// phone:threadsAt: a list, and when it was read.
struct ThreadsAtAnswer: Decodable, Sendable {
    var rows: [PhoneThread]
    var at: Double
}

/// phone:threadsSince: rows written since, in any view, and threads gone.
struct ThreadsSinceAnswer: Decodable, Sendable {
    struct Row: Decodable, Sendable {
        var thread: PhoneThread
        var view: String
        var updatedMs: Double
        private enum Keys: String, CodingKey { case view, updatedMs }
        init(from decoder: Decoder) throws {
            thread = try PhoneThread(from: decoder)
            let c = try decoder.container(keyedBy: Keys.self)
            view = try c.decode(String.self, forKey: .view)
            updatedMs = try c.decode(Double.self, forKey: .updatedMs)
        }
    }
    var rows: [Row]
    var gone: [String]
    var more: Bool?
}

/// The inbox as a phone holds it while following phone:threadsSince.
struct InboxChanges: Sendable {
    /// A row is stamped by the mutation that wrote it, which can commit just
    /// after one stamped later, so it asks from a little before the newest.
    static let marginMs: Double = 5000
    private(set) var rows: [PhoneThread]
    private(set) var since: Double

    init(rows: [PhoneThread], at: Double) {
        self.rows = rows
        since = at - Self.marginMs
    }

    mutating func merge(_ answer: ThreadsSinceAnswer) {
        var byId = Dictionary(rows.map { ($0.threadId, $0) }, uniquingKeysWith: { _, new in new })
        for row in answer.rows {
            if row.view == ThreadsView.inbox.rawValue { byId[row.thread.threadId] = row.thread } else { byId[row.thread.threadId] = nil }
            since = max(since, row.updatedMs - Self.marginMs)
        }
        for id in answer.gone { byId[id] = nil }
        rows = byId.values.sorted { $0.lastActivityAt > $1.lastActivityAt }
    }
}

/// A row of phone:wakes (backend API 45): an active schedule, the thread it
/// messages, and when.
struct ScheduleWake: Decodable, Sendable {
    var scheduleId: String
    var threadId: String?
    @OptionalFlexibleDate var nextRunAt: Date?

    private enum Keys: String, CodingKey { case scheduleId, threadId, nextRunAt }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        scheduleId = try c.decode(String.self, forKey: .scheduleId)
        threadId = (try? c.decodeIfPresent(String.self, forKey: .threadId)).flatMap { $0 }
        _nextRunAt = try c.decode(OptionalFlexibleDate.self, forKey: .nextRunAt)
    }
}
