import Foundation
import Testing
@testable import ThreadbearKit

struct ProjectTasksTests {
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
