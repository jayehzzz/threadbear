import Foundation
import Testing
@testable import ThreadbearKit

/// Tasks in the Inbox, against the cases the desktop app and the website run too.
@Suite struct InboxTasksTests {
    struct Cases: Decodable {
        struct Finished: Decodable { var taskId: String; var threadId: String }
        struct Case: Decodable {
            var name: String
            var views: [SavedTaskView]
            var tasks: [PhoneTask]
            var inbox: [String]?
            var finished: [Finished]?
            var expect: [String]
        }
        var now: String
        var cases: [Case]
    }

    @Test func theSharedCases() throws {
        // ios/ThreadbearKit/Tests/ThreadbearKitTests/ -> the repo.
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let url = repo.appendingPathComponent("shared/cases/inbox-tasks.json")
        let file = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: url))
        let now = try #require(ISODate.parse(file.now))
        #expect(file.cases.count >= 18)
        for c in file.cases {
            let tasks = c.tasks.map { t -> TaskView.Pair in (t, ProjectTasks.status(t) { _ in nil }, ProjectTasks.needsYou(t) { _ in nil }) }
            let finished = Dictionary((c.finished ?? []).map { ($0.taskId, $0.threadId) }, uniquingKeysWith: { first, _ in first })
            let got = InboxTasks.list(views: c.views, tasks: tasks, finished: finished, inbox: Set(c.inbox ?? []), now: now,
                                      timeZone: try #require(TimeZone(secondsFromGMT: 0)))
            #expect(got.map(\.task.id) == c.expect, "\(c.name)")
        }
    }

    @Test func oneMoreThanFitsIsJustShown() {
        #expect(InboxTasks.countShown(6, all: false) == (6, 0))
        #expect(InboxTasks.countShown(9, all: false) == (5, 4))
        #expect(InboxTasks.countShown(9, all: true) == (9, 0))
    }

    /// The phone saves the views back to its own storage: the tick has to survive.
    @Test func theTickSurvivesSaving() throws {
        let views = SavedTaskView.listViews(.array([.object(["id": .string("a"), "name": .string("A"), "inbox": .bool(true)]), .object(["id": .string("b"), "name": .string("B")])]))
        let back = try JSONDecoder().decode([SavedTaskView].self, from: JSONEncoder().encode(views))
        #expect(back.map(\.showsInInbox) == [true, false])
    }
}
