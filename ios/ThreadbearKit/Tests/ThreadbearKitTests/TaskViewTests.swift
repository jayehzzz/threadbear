import Foundation
import Testing
@testable import ThreadbearKit

/// The same cases as web/src/task-view.test.ts and the Mac's task_view.rs.
struct TaskViewTests {
    let now = ISO8601DateFormatter().date(from: "2026-12-17T12:00:00Z")!

    func iso(_ hoursAgo: Double) -> String {
        ISO8601DateFormatter().string(from: now.addingTimeInterval(-hoursAgo * 3600))
    }

    func task(_ n: Int, _ title: String, hoursAgo: Double? = nil, state: PhoneTask.State = .todo, type: PhoneTask.Kind = .task,
              parent: Int? = nil, by: String = "you", priority: String? = nil, due: String? = nil, list: String? = nil,
              projectIds: [String]? = nil, projectId: String = "p1", changedHoursAgo: Double? = nil) -> PhoneTask {
        var t = PhoneTask(id: "k\(n)", number: n, projectId: projectId, type: type, title: title, state: state,
                          parentId: parent.map { "k\($0)" }, order: Double(n), priority: priority, due: due, by: by,
                          createdAt: iso(hoursAgo ?? Double(n)), updatedAt: iso(changedHoursAgo ?? hoursAgo ?? Double(n)))
        t.list = list
        t.projectIds = projectIds
        return t
    }

    func pairs(_ tasks: [PhoneTask]) -> [TaskView.Pair] {
        tasks.map { ($0, ProjectTasks.status($0) { _ in nil }, ProjectTasks.needsYou($0) { _ in nil }) }
    }

    func view(_ tasks: [PhoneTask], _ show: TaskShow = TaskShow(), _ sort: TaskSort = .added) -> [TaskLine] {
        TaskView.lines(pairs(tasks), all: pairs(tasks), show: show, sort: sort)
    }

    @Test func opensOnOpenTasksTheOneAddedLastFirst() {
        let old = task(1, "old", hoursAgo: 48)
        let fresh = task(2, "fresh", hoursAgo: 1)
        let done = task(3, "done", hoursAgo: 0, state: .done)
        #expect(view([old, fresh, done]).map(\.task.title) == ["fresh", "old"])
        #expect(view([old, fresh, done], TaskShow(closed: true)).map(\.task.title) == ["done", "fresh", "old"])
        #expect(view([old, fresh, done], TaskShow(), .oldest).map(\.task.title) == ["old", "fresh"])
    }

    @Test func subtasksFoldIntoTheirParentWithADoneCountUnlessOneNeedsYou() {
        let parent = task(1, "parent")
        let a = task(2, "a", state: .done, parent: 1)
        let b = task(3, "b", parent: 1)
        let gone = task(4, "gone", state: .dropped, parent: 1)
        let asks = task(5, "asks", type: .question, parent: 1)
        let lines = view([parent, a, b, gone, asks])
        #expect(lines.map(\.task.title) == ["parent", "asks"])
        #expect(lines[0].subtasks?.done == 1 && lines[0].subtasks?.total == 3)
        let flat = view([parent, a, b, asks], TaskShow(subtaskRows: true))
        #expect(Set(flat.map(\.task.title)) == ["parent", "b", "asks"])
        #expect(flat.first { $0.task.title == "parent" }?.subtasks == nil)
    }

    @Test func theAgentSwitchHidesWhatAgentsAndTheLibrarianAdded() {
        let tasks = [task(1, "mine"), task(2, "agents", by: "agent"), task(3, "librarians", by: "librarian")]
        #expect(view(tasks).count == 3)
        #expect(view(tasks, TaskShow(agentAdded: false)).map(\.task.title) == ["mine"])
    }

    @Test func priorityAndDueSortsPutTheUnsetOnesLast() {
        let none = task(1, "none", hoursAgo: 0)
        let low = task(2, "low", priority: "low")
        let urgent = task(3, "urgent", priority: "urgent")
        #expect(view([none, low, urgent], TaskShow(), .priority).map(\.task.title) == ["urgent", "low", "none"])
        let later = task(4, "later", due: "2026-12-30")
        let soon = task(5, "soon", due: "2026-12-20")
        #expect(view([none, later, soon], TaskShow(), .due).map(\.task.title) == ["soon", "later", "none"])
        #expect(TaskView.when(soon, sort: .due, now: now) == "20 Dec")
        #expect(TaskView.when(none, sort: .added, now: now) == "now")
        #expect(TaskView.when(task(6, "old", hoursAgo: 15 * 24), sort: .added, now: now) == "2w")
    }

    @Test func groupingByStatusIsAHeadingPerGroupInStatusOrderKeepingTheSort() {
        let tasks = [
            task(1, "backlog", list: "Backlog"), task(2, "waiting", state: .waiting), task(3, "doing", state: .doing),
            task(4, "question", type: .question), task(5, "plain"), task(6, "next", list: "Up next"),
            task(7, "dropped", state: .dropped), task(8, "done", state: .done),
        ]
        let s = TaskView.sections(view(tasks, TaskShow(closed: true)), group: .status, projects: [])
        #expect(s.map(\.title) == ["In progress", "To do", "Complete"])
        // Added an hour apart, 1 the latest: newest first within a status.
        #expect(s.map { $0.lines.map(\.task.title) }
            == [["doing", "waiting"], ["next", "question", "plain", "backlog"], ["done", "dropped"]])
        let oldest = TaskView.sections(view(tasks, TaskShow(), .oldest), group: .status, projects: [])
        #expect(oldest[1].lines.map(\.task.title) == ["next", "plain", "question", "backlog"])
        #expect(s[1].lines.map(\.needsYou) == [false, true, false, false])
    }

    @Test func aRowNamesItsStatusOnlyWhenItsGroupDoesNot() {
        #expect(TaskStatus.allCases.compactMap(\.rowTitle) == ["Up next", "Backlog", "Waiting", "Dropped"])
    }

    @Test func quietCoversTheToDoGroupButNeverOneNeedingYou() {
        let old = 20.0 * 24
        let parent = task(1, "parent")
        let kids = [
            task(2, "backlog", parent: 1, by: "agent", list: "Backlog", changedHoursAgo: old),
            task(3, "next", parent: 1, by: "agent", list: "Up next", changedHoursAgo: old),
            task(4, "waiting", state: .waiting, parent: 1, by: "agent", changedHoursAgo: old),
            task(5, "doing", state: .doing, parent: 1, by: "agent", changedHoursAgo: old),
            task(6, "asks", type: .question, parent: 1, by: "agent", changedHoursAgo: old),
        ]
        let all = pairs([parent] + kids)
        #expect(all.filter { TaskView.isQuiet($0, all, now: now) }.map(\.task.title) == ["backlog", "next", "waiting"])
    }

    @Test func groupingByProjectShowsATaskInTwoProjectsUnderBoth() {
        let both = task(1, "both", projectIds: ["p1", "p2"])
        let loose = task(2, "loose", projectId: "unfiled")
        let stray = task(3, "stray", projectId: "p9")
        let s = TaskView.sections(view([both, loose, stray]), group: .project, projects: [("p1", "One"), ("p2", "Two")])
        #expect(s.map(\.title) == ["One", "Two", "p9", "No project"])
        #expect(s.map { $0.lines.map(\.task.title) } == [["both"], ["both"], ["stray"], ["loose"]])
    }

    @Test func unfoldingShowsSubtasksWithUntouchedAgentOnesSunkIntoOneQuietLine() {
        let parent = task(1, "parent")
        let live = task(3, "live", parent: 1, by: "agent")
        var finished = task(2, "finished", state: .done, parent: 1)
        finished.order = 1
        let stale = task(4, "stale", parent: 1, by: "agent", changedHoursAgo: 20 * 24)
        let all = pairs([parent, live, finished, stale])
        let lines = TaskView.lines(all, all: all, show: TaskShow(), sort: .added)
        func shape(_ unfolded: Set<String>) -> [String] {
            TaskView.rows(lines, all: all, unfolded: unfolded, show: TaskShow(), now: now).map {
                switch $0 {
                case let .task(line, depth, open, quiet):
                    "\(line.task.title)@\(depth)\(open.map { $0 ? " open" : " shut" } ?? "")\(quiet ? " dim" : "")"
                case let .quiet(_, count, depth, _):
                    "quiet \(count)@\(depth)"
                }
            }
        }
        #expect(shape([]) == ["parent@0 shut"])
        #expect(shape(["k1"]) == ["parent@0 open", "live@1", "finished@1", "quiet 1@1"])
        #expect(shape(["k1", TaskView.quietKey("k1")]) == ["parent@0 open", "live@1", "finished@1", "quiet 1@1", "stale@1 dim"])
    }

    @Test func countsOpenNeedingYouAndAddedThisWeek() {
        let tasks = [task(1, "q", type: .question), task(2, "d", state: .done), task(3, "old", hoursAgo: 240)]
        #expect(TaskView.counts(pairs(tasks), now: now) == TaskCounts(open: 2, needsYou: 1, addedThisWeek: 2))
    }

    @Test func readsTheFieldsTheListSortsBy() throws {
        let json = #"{"id":"t","number":1,"projectId":"unfiled","type":"task","title":"T","state":"todo","threadIds":[],"order":1,"rev":1,"by":"agent","priority":"high","due":"2026-12-20","createdAt":"2026-12-16T05:57:36.174Z","updatedAt":"2026-12-16T06:00:00Z"}"#
        let t = try JSONDecoder().decode(PhoneTask.self, from: Data(json.utf8))
        #expect(t.by == "agent" && t.priority == "high" && t.due == "2026-12-20")
        #expect(TaskView.added(t) != nil)
    }
}

/// The New task box's text, as the Mac's task_capture.rs tests it.
struct TaskCaptureTests {
    @Test func shortTextIsTheTitleAndLongTextSavesWithARoughOne() {
        let short = TaskCapture.captured("  Fix the login bug ")
        #expect(short == CapturedTask(title: "Fix the login bug", details: nil, autoTitle: false))

        let said = "I need to register for the Acme drone photo offer so we can make some money from my pics."
        let long = TaskCapture.captured(said)
        #expect(long == CapturedTask(title: "Register for the Acme drone photo offer", details: said, autoTitle: true))
    }

    @Test func aSecondLineMeansTheRunnerTitlesIt() {
        let task = TaskCapture.captured("Pick a venue\nSomewhere near the station")
        #expect(task.title == "Pick a venue")
        #expect(task.autoTitle)
    }

    @Test func roughTitlesKeepQuestionsAndFitTheRunnerLimit() {
        #expect(TaskCapture.roughTitle("Should we move the backups to Postgres? It keeps falling over at night")
            == "Should we move the backups to Postgres?")
        let title = TaskCapture.roughTitle("look into why the phone app shows the Mac as offline after three minutes even when it is fine")
        #expect(title == "Look into why the phone app shows the Mac as offline after")
        #expect(title.utf16.count <= TaskCapture.keepAsTitle)
        let emoji = TaskCapture.roughTitle(String(repeating: "🌱", count: 70))
        #expect(emoji.utf16.count <= TaskCapture.keepAsTitle && !emoji.isEmpty)
    }

    @Test func everyChipLeftAloneIsFilledInAndPickedOnesAreSent() {
        var picks = TaskPicks()
        picks.priority = .chosen("high")
        picks.projects = .chosen(["p1"])
        picks.kind = .chosen(nil)
        let task = TaskCapture.newTask("Fix the login bug", picks: picks)
        #expect(task.title == "Fix the login bug" && task.details == nil)
        #expect(task.priority == "high" && task.projectIds == ["p1"] && task.kind == nil)
        #expect(task.autoFields == [.list, .tags, .due])

        let long = TaskCapture.newTask("Book the van for Saturday. We need it for the market stall tables", picks: TaskPicks())
        #expect(long.autoFields == TaskAutoField.allCases)
        #expect(long.title == "Book the van for Saturday")
        #expect(long.details == "Book the van for Saturday. We need it for the market stall tables")
    }

    @Test func dueDatesAreDays() {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "Australia/Perth")!
        let date = ISO8601DateFormatter().date(from: "2026-12-19T20:00:00Z")!
        #expect(TaskCapture.dueString(date, calendar: cal) == "2026-12-20")
    }
}
