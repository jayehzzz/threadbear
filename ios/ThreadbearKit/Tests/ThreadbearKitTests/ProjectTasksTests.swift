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
        #expect(groups.map(\.0) == [.needsYou, .doing, .waiting, .todo, .done])
        // The watering rota is To do itself but sits under its Doing parent.
        let doing = groups.first { $0.0 == .doing }!.1
        #expect(doing.map(\.task.number) == [1, 4])
        #expect(doing.map(\.depth) == [0, 1])
        #expect(groups.first { $0.0 == .needsYou }!.1.map(\.task.type) == [.question])
        #expect(TaskStatus.todo.folded && TaskStatus.done.folded && !TaskStatus.needsYou.folded)
    }

    @Test func aThreadWaitingOnYouOrRunningMovesItsTask() {
        let t = PhoneTask(id: "t_aaaaaa1", number: 1, projectId: "p", title: "x", threadIds: ["th"])
        #expect(ProjectTasks.status(t) { _ in nil } == .todo)
        #expect(ProjectTasks.status(t) { _ in .running } == .doing)
        #expect(ProjectTasks.status(t) { _ in .needsYou } == .needsYou)
    }

    @Test func aQuestionOrTaskOnYouIsDoingWhileItsThreadRuns() {
        let question = PhoneTask(id: "t_aaaaaa1", number: 1, projectId: "p", type: .question, title: "q", threadIds: ["th", "th2"])
        let mine = PhoneTask(id: "t_aaaaaa2", number: 2, projectId: "p", title: "x", owner: .init(kind: "you"), threadIds: ["th", "th2"])
        for t in [question, mine] {
            #expect(ProjectTasks.status(t) { _ in .running } == .doing)
            #expect(ProjectTasks.status(t) { _ in nil } == .needsYou)
            #expect(ProjectTasks.status(t) { $0 == "th" ? .running : .needsYou } == .needsYou)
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
