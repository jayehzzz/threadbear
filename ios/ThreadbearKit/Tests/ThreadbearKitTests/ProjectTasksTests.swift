import Foundation
import Testing
@testable import ThreadbearKit

struct ProjectTasksTests {
    @Test func workspaceReadsUnfiledTasksAndCommentsWhileRunnerIsAsleep() throws {
        let runner = try JSONDecoder().decode(PhoneRunner.self, from: Data(#"{"runnerId":"m","name":"Mac","lastSeenAt":"2025-01-01T00:00:00Z","taskWorkspace":true}"#.utf8))
        #expect(runner.taskWorkspace == true)
        #expect(!runner.isOnline(at: runner.lastSeenAt.addingTimeInterval(200)))
        let task = try JSONDecoder().decode(PhoneTask.self, from: Data(#"{"id":"t","number":1,"projectId":"unfiled","projectIds":[],"tags":["idea"],"list":"Backlog","type":"task","title":"Later","state":"todo","threadIds":[],"order":1,"rev":1}"#.utf8))
        #expect(task.projectIds == [] && task.tags == ["idea"] && task.list == "Backlog")
        let page = try JSONDecoder().decode(PhoneActivityPage.self, from: Data(#"{"items":[{"id":"e","taskId":"t","kind":"comment","by":"agent","createdAt":"2026-12-10T00:00:00Z","body":"Ready to test"}]}"#.utf8))
        #expect(page.items.first?.body == "Ready to test")
    }

    @Test func groupsAsTheMacDoesWithSubtasksUnderTheirParent() {
        let groups = ProjectTasks.grouped(FakeBackend.sampleTasks)
        #expect(groups.map(\.0) == [.inProgress, .toDo, .complete])
        // The watering rota is To do itself but sits under its In progress
        // parent, and the timber, waiting, comes after what's under way.
        #expect(groups[0].1.map(\.task.number) == [1, 4, 3])
        #expect(groups[0].1.map(\.depth) == [0, 1, 0])
        #expect(groups[0].1.map(\.status) == [.doing, .todo, .waiting])
        #expect(groups.flatMap(\.1).filter(\.needsYou).map(\.task.type) == [.question])
        #expect(TaskStatusGroup.toDo.folded && TaskStatusGroup.complete.folded && !TaskStatusGroup.inProgress.folded)
    }

    @Test func aGroupsRowsGoByStatusThenTheirOwnOrder() {
        func task(_ n: Int, _ list: String?) -> PhoneTask {
            var t = PhoneTask(id: "t\(n)", number: n, projectId: "p", title: "x")
            t.list = list
            return t
        }
        let groups = ProjectTasks.grouped([task(1, "Backlog"), task(2, nil), task(3, "Up next"), task(4, "Ideas")])
        #expect(groups.map(\.0) == [.toDo])
        #expect(groups[0].1.map(\.task.number) == [3, 2, 4, 1])
    }

    @Test func theGroupsAndTheirStatuses() {
        #expect(TaskStatusGroup.allCases.map(\.title) == ["To do", "In progress", "Complete"])
        #expect(TaskStatusGroup.allCases.map { $0.statuses.map(\.title) }
            == [["Up next", "To do", "Backlog"], ["In progress", "Waiting"], ["Done", "Dropped"]])
    }

    struct StatusCase: Decodable {
        struct Expect: Decodable, Equatable { var status: String; var needsYou: Bool }
        var name: String
        var task: PhoneTask
        var threads: [String: String]
        var expect: Expect
    }

    /// The cases every copy of the rule runs.
    @Test func statusAndNeedsYouAsTheSharedCases() throws {
        struct Cases: Decodable { var cases: [StatusCase] }
        // ios/ThreadbearKit/Tests/ThreadbearKitTests/ -> the repo.
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let url = repo.appendingPathComponent("shared/cases/task-status.json")
        let cases = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: url)).cases
        #expect(cases.count >= 30)
        for c in cases {
            let thread: (String) -> TaskThreadLive? = { id in
                switch c.threads[id] {
                case "running": .running
                case "needsYou": .needsYou
                default: nil
                }
            }
            let got = StatusCase.Expect(status: ProjectTasks.status(c.task, thread: thread).rawValue, needsYou: ProjectTasks.needsYou(c.task, thread: thread))
            #expect(got == c.expect, "\(c.name)")
        }
    }

    @Test func readsTheBackendsRowsAndSkipsOnesItCannot() throws {
        let json = """
        [{"id":"t_aaaaaa1","number":1,"projectId":"p","type":"task","title":"A","state":"todo","threadIds":[],"order":1,"by":"agent","rev":3,"createdAt":"c","updatedAt":"u","owner":{"kind":"person","name":"Sam"}},
         {"id":"t_aaaaaa2","number":2,"projectId":"p","type":"epic","title":"B","state":"todo","threadIds":[],"order":2,"by":"agent","rev":1,"createdAt":"c","updatedAt":"u"}]
        """
        let list = try #require(try [PhoneTask].decodeLossily(Data(json.utf8)) as? [PhoneTask])
        #expect(list.map(\.title) == ["A"])
        #expect(list[0].ownerLabel == "Sam")
        #expect(list[0].rev == 3)
    }
}

@Suite struct FollowUpTaskTests {
    @Test func aShortRowIsItsOwnTitle() {
        #expect(FollowUpTask.title("Install the latest build on my phone.") == "Install the latest build on my phone")
        #expect(FollowUpTask.title("  Check   the\nlogs ") == "Check the logs")
    }

    @Test func linksBecomeTheirWords() {
        let row = "Review [PR #59](https://github.com/o/r/pull/59) and [the thread](thread:abc)"
        #expect(FollowUpTask.title(row) == "Review PR #59 and the thread")
        #expect(FollowUpTask.details(row) == "Review PR #59 and the thread")
    }

    @Test func aLongRowIsCutAtAWordWithNothingHanging() {
        let row = "Write the popup pages for the release and check every one on a narrow phone, then the wide one and the tablet"
        let title = FollowUpTask.title(row)
        #expect(title.utf16.count <= FollowUpTask.titleMax)
        #expect(row.hasPrefix(title))
        #expect(title == "Write the popup pages for the release and check every one on a narrow phone")
        // Details keep the whole row.
        #expect(FollowUpTask.details(row) == row)
    }

    @Test func oneHugeWordIsCutShort() {
        let title = FollowUpTask.title(String(repeating: "a", count: 120))
        #expect(title.utf16.count == FollowUpTask.titleMax)
    }
}
