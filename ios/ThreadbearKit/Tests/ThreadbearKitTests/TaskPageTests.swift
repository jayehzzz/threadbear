import Foundation
import Synchronization
import Testing
@testable import ThreadbearKit

/// The phone Tasks page's logic: view chips, due dates, the Board, the
/// Month and changing a task. The Mac's cases where it has them
/// (desktop/core/src/task_calendar.rs, task_badge.rs).
struct TaskPageTests {
    let today = TaskDay(year: 2026, month: 12, day: 19) // a Saturday

    func task(_ n: Int, state: PhoneTask.State = .todo, type: PhoneTask.Kind = .task, priority: String? = nil, due: String? = nil,
              list: String? = nil, projectIds: [String]? = nil, parent: Int? = nil, owner: String? = nil) -> PhoneTask {
        var t = PhoneTask(id: "k\(n)", number: n, projectId: "p1", type: type, title: "T\(n)", state: state,
                          owner: owner.map { .init(kind: $0) }, parentId: parent.map { "k\($0)" }, priority: priority, due: due, by: "you")
        t.list = list
        t.projectIds = projectIds
        return t
    }

    func pairs(_ tasks: [PhoneTask]) -> [TaskView.Pair] {
        tasks.map { ($0, ProjectTasks.status($0) { _ in nil }, ProjectTasks.needsYou($0) { _ in nil }) }
    }

    func lines(_ tasks: [PhoneTask], subtaskRows: Bool = false) -> [TaskLine] {
        let all = pairs(tasks)
        return TaskView.lines(all, all: all, show: TaskShow(subtaskRows: subtaskRows), sort: .added)
    }

    // MARK: Days

    @Test func readsPlainDaysAndTimesWhereThePhoneIs() {
        let perth = TimeZone(secondsFromGMT: 8 * 3600)!
        #expect(TaskDates.findDueDay("2026-12-21", timeZone: perth) == TaskDay(year: 2026, month: 12, day: 21))
        // 16:00 UTC on the 20th is the 21st in Perth, still the 20th in London.
        #expect(TaskDates.findDueDay("2026-12-20T16:00:00Z", timeZone: perth) == TaskDay(year: 2026, month: 12, day: 21))
        #expect(TaskDates.findDueDay("2026-12-20T16:00:00.000Z", timeZone: TimeZone(identifier: "Europe/London")!)
            == TaskDay(year: 2026, month: 12, day: 20))
        #expect(TaskDates.findDueDay("not a date") == nil)
        #expect(TaskDates.findDueDay(nil) == nil)
        #expect(TaskDates.findDueDay("2026-13-01") == nil)
    }

    @Test func dayArithmeticCrossesMonthsAndYears() {
        #expect(today.weekdayFromMonday == 5)
        #expect(today.addingDays(13) == TaskDay(year: 2027, month: 1, day: 1))
        #expect(TaskDay(year: 2026, month: 3, day: 31).addingMonths(-1) == TaskDay(year: 2026, month: 2, day: 28))
        #expect(today.countDays(to: TaskDay(year: 2026, month: 12, day: 17)) == -2)
        #expect(today.text == "2026-12-19")
        #expect(today.shortTitle == "Sat 19" && today.mediumTitle == "Sat 19 Dec" && today.monthTitle == "December 2026")
    }

    @Test func dueLabelsSayHowLateOrWhichDay() {
        func label(_ days: Int) -> DueLabel { TaskDates.getDueLabel(today.addingDays(days), today: today) }
        #expect(label(-2) == DueLabel(text: "2 days late", tone: .late))
        #expect(label(-1) == DueLabel(text: "Yesterday", tone: .late))
        #expect(label(0) == DueLabel(text: "Today", tone: .today))
        #expect(label(2) == DueLabel(text: "Mon 21", tone: .upcoming))
        #expect(label(6) == DueLabel(text: "Fri 25", tone: .upcoming))
        #expect(label(7) == DueLabel(text: "Sat 26 Dec", tone: .upcoming))
        #expect(label(20) == DueLabel(text: "Fri 8 Jan 2027", tone: .upcoming))
    }

    @Test func quickPicksAreTodayTomorrowMondayAndTheWeekAfter() {
        #expect(TaskDates.listDuePicks(today: today).map(\.title) == ["Today", "Tomorrow", "Monday", "Next week"])
        #expect(TaskDates.listDuePicks(today: today).map(\.day.text) == ["2026-12-19", "2026-12-20", "2026-12-21", "2026-12-28"])
        // On a Sunday the coming Monday is tomorrow, so it isn't offered twice.
        let sunday = today.addingDays(1)
        #expect(TaskDates.listDuePicks(today: sunday).map(\.title) == ["Today", "Tomorrow", "Next week"])
        #expect(TaskDates.listDuePicks(today: sunday).last?.day.text == "2026-12-28")
        // On a Monday it's the next one.
        let monday = today.addingDays(2)
        #expect(TaskDates.listDuePicks(today: monday).map(\.day.text) == ["2026-12-21", "2026-12-22", "2026-12-28", "2027-01-04"])
    }

    // MARK: Chips

    @Test func pressingIsTheBadgesRule() {
        let tasks = [
            task(1, due: "2026-12-17"), // late
            task(2, due: "2026-12-19"), // today
            task(3, priority: "urgent"), // urgent, no date
            task(4, priority: "urgent", due: "2026-12-18"), // both, counted once
            task(5, due: "2026-12-20"), // tomorrow: no
            task(6, state: .done, due: "2026-12-17"), // closed: no
            task(7, due: "2026-12-18T23:30:00Z"), // a time: its local day
        ]
        let utc = TimeZone(identifier: "UTC")!
        #expect(tasks.filter { TaskFilters.isPressing($0, today: today, timeZone: utc) }.map(\.number) == [1, 2, 3, 4, 7])
        let counts = TaskFilters.countOpenTasks(pairs(tasks), filters: TaskFilter.fixedFilters, today: today, timeZone: utc)
        #expect(counts[.pressing] == 5)
        #expect(counts[.all] == 6)
    }

    @Test func chipsMatchTheMacsViews() {
        let tasks = [
            task(1, list: "Up next"),
            task(2, list: "Backlog"),
            task(3, state: .doing, list: "Backlog"), // in progress, not Backlog
            task(4, type: .question, owner: "you"),
            task(5, projectIds: []),
            task(6, projectIds: ["p2", "p3"]),
        ]
        let counts = TaskFilters.countOpenTasks(pairs(tasks), filters: TaskFilter.fixedFilters + [.project("p3"), .project("p1")], today: today)
        #expect(counts[.upNext] == 1)
        #expect(counts[.backlog] == 1)
        #expect(counts[.needsYou] == 1)
        #expect(counts[.noProject] == 1)
        #expect(counts[.project("p3")] == 1)
        // Without projectIds a task is in its projectId.
        #expect(counts[.project("p1")] == 4)
    }

    @Test func aChipIsKeptByItsKey() {
        for f in TaskFilter.fixedFilters + [.project("p_x:1")] { #expect(TaskFilter(storageKey: f.storageKey) == f) }
        #expect(TaskFilter(storageKey: "someday") == .all)
        #expect(TaskFilter(storageKey: "project:") == .all)
    }

    // MARK: Saved views

    /// A synced list as the Mac writes it: Pressing, a priority view with
    /// its own sort and grouping, one for done tasks and one for agents'.
    func syncedViews() throws -> [SavedTaskView] {
        let text = """
        [{"id":"v_pressing","name":"Pressing","builtin":"pressing","filter":{"all":[]}},
         {"id":"v_high","name":"High","sort":"due","group":"status","layout":"board",
          "filter":{"all":[{"field":"priority","op":"is","values":["high","urgent"]}]}},
         {"id":"v_done","name":"Done","filter":{"all":[{"field":"status","op":"is","values":["done"]}]}},
         {"id":"v_agents","name":"From agents","filter":{"all":[{"field":"addedBy","op":"is","values":["agent"]}]}}]
        """
        return SavedTaskView.listViews(try JSONValue.decode(Data(text.utf8)))
    }

    @Test func aSyncedListReplacesTheFixedChips() throws {
        let views = try syncedViews()
        #expect(TaskFilter.listChips(views: nil) == TaskFilter.fixedFilters)
        #expect(TaskFilter.listChips(views: []) == [.all], "an empty synced list still replaces them")
        #expect(TaskFilter.listChips(views: views) == [.all, .view("v_pressing"), .view("v_high"), .view("v_done"), .view("v_agents")])
        #expect(TaskFilter.view("v_high").findView(in: views)?.name == "High")
        #expect(TaskFilter.view("v_gone").findView(in: views) == nil)
        #expect(TaskFilter.pressing.findView(in: views) == nil)
    }

    @Test func savedViewChipsMatchAndCountAsTheFixedOnesDo() throws {
        let views = try syncedViews()
        let utc = TimeZone(identifier: "UTC")!
        let now = try #require(ISO8601DateFormatter().date(from: "2026-12-19T12:00:00Z"))
        var agents = task(6)
        agents.by = "agent"
        let tasks = [
            task(1, priority: "urgent"), // pressing and high
            task(2, priority: "high"),
            task(3, due: "2026-12-18"), // pressing
            task(4, state: .done, priority: "high"), // closed: not counted
            task(5),
            agents,
        ]
        let chips = TaskFilter.listChips(views: views)
        let counts = TaskFilters.countOpenTasks(pairs(tasks), filters: chips, today: today, timeZone: utc, views: views, now: now)
        #expect(counts[.all] == 5)
        #expect(counts[.view("v_pressing")] == 2, "the builtin is the badge's rule")
        #expect(counts[.view("v_pressing")] == TaskFilters.countOpenTasks(pairs(tasks), filters: [.pressing], today: today, timeZone: utc)[.pressing])
        #expect(counts[.view("v_high")] == 2)
        #expect(counts[.view("v_done")] == 0, "open tasks only, as every chip counts")
        #expect(counts[.view("v_agents")] == 1)
        let done = pairs(tasks).filter { TaskFilter.view("v_done").matches($0.task, status: $0.status, needsYou: $0.needsYou, today: today, timeZone: utc, views: views, now: now) }
        #expect(done.map(\.task.number) == [4])
        #expect(!TaskFilter.view("v_gone").matches(tasks[0], status: .todo, needsYou: false, today: today, views: views, now: now))
    }

    @Test func aRememberedChipFallsBackWhenTheListChanges() throws {
        let views = try syncedViews()
        #expect(TaskFilter(storageKey: TaskFilter.view("v_high").storageKey) == .view("v_high"))
        #expect(TaskFilter(storageKey: "view:") == .all)
        #expect(TaskFilter.view("v_high").resolve(views: views) == .view("v_high"))
        #expect(TaskFilter.view("v_gone").resolve(views: views) == .all, "a view deleted on the Mac")
        #expect(TaskFilter.view("v_high").resolve(views: nil) == .all, "no synced list: only the fixed chips")
        #expect(TaskFilter.pressing.resolve(views: views) == .view("v_pressing"))
        #expect(TaskFilter.pressing.resolve(views: Array(views.dropFirst())) == .all)
        #expect(TaskFilter.pressing.resolve(views: nil) == .pressing)
        for f in [TaskFilter.needsYou, .upNext, .backlog, .noProject] {
            #expect(f.resolve(views: views) == .all)
            #expect(f.resolve(views: nil) == f)
        }
        #expect(TaskFilter.project("p1").resolve(views: views) == .project("p1"))
        #expect(TaskFilter.all.resolve(views: []) == .all)
    }

    @Test func aViewAskingForDoneOrAgentsTasksShowsThemWhateverTheSwitches() throws {
        let views = try syncedViews()
        let off = TaskShow(closed: false, subtaskRows: true, agentAdded: false)
        #expect(off.applying(nil) == off)
        #expect(off.applying(views[1]) == off)
        #expect(off.applying(views[2]) == TaskShow(closed: true, subtaskRows: true, agentAdded: false))
        #expect(off.applying(views[3]) == TaskShow(closed: false, subtaskRows: true, agentAdded: true))
        #expect(TaskShow(closed: true).applying(views[1]).closed, "a switch already on stays on")
        #expect(views[1].sort == .due && views[1].group == .status)
    }

    @Test func userPrefsReadTheSyncedViewsLeniently() throws {
        let row = """
        {"accent":"blue","taskViews":[{"id":"v_a","name":"A","filter":{"all":[]}},{"name":"no id"}],"revs":{"accent":2,"taskViews":3}}
        """
        let prefs = try JSONDecoder().decode(UserPrefsSnapshot.self, from: Data(row.utf8))
        #expect(prefs.taskViews?.map(\.id) == ["v_a"])
        #expect(prefs.accent == "blue")
        #expect(prefs.rev(for: "taskViews") == 3)
        let none = try JSONDecoder().decode(UserPrefsSnapshot.self, from: Data(#"{"revs":{}}"#.utf8))
        #expect(none.taskViews == nil)
        let empty = try JSONDecoder().decode(UserPrefsSnapshot.self, from: Data(#"{"taskViews":[],"revs":{}}"#.utf8))
        #expect(empty.taskViews == [])
        #expect(try JSONDecoder().decode(UserPrefsSnapshot.self, from: JSONEncoder().encode(prefs)) == prefs)
    }

    @Test func searchFindsEveryWordAnywhere() {
        var t = task(1)
        t.title = "Compare SQLite and plain files"
        t.details = "Time a search"
        t.tags = ["storage"]
        #expect(TaskFilters.matchesSearch(t, query: "sqlite TIME"))
        #expect(TaskFilters.matchesSearch(t, query: "storage"))
        #expect(!TaskFilters.matchesSearch(t, query: "sqlite postgres"))
        #expect(TaskFilters.matchesSearch(t, query: "  "))
    }

    // MARK: Board

    @Test func boardColumnsGoInTheMacsOrderAndSkipEmptyOnes() {
        let tasks = [task(1, state: .waiting), task(2, list: "Backlog"), task(3, state: .doing), task(4), task(5, state: .done),
                     task(6, type: .question, list: "Up next")]
        #expect(TaskFilters.listBoardColumns(lines(tasks)).map(\.status) == [.backlog, .todo, .upNext, .doing, .waiting])
        let all = pairs(tasks)
        let withClosed = TaskView.lines(all, all: all, show: TaskShow(closed: true), sort: .added)
        #expect(TaskFilters.listBoardColumns(withClosed).last?.status == .done)
    }

    // MARK: Month

    @Test func december2026RunsMonday30NovemberToSunday3January() {
        let w = TaskMonth.listWeeks(TaskDay(year: 2026, month: 12, day: 18))
        #expect(w.count == 5)
        #expect(w[0][0] == TaskDay(year: 2026, month: 11, day: 30))
        #expect(w[0][1] == TaskDay(year: 2026, month: 12, day: 1))
        #expect(w[4][6] == TaskDay(year: 2027, month: 1, day: 3))
        // February 2027 starts on a Monday and has exactly four weeks.
        #expect(TaskMonth.listWeeks(TaskDay(year: 2027, month: 2, day: 10)).count == 4)
        // August 2027: Sunday the 1st, Tuesday the 31st.
        let august = TaskMonth.listWeeks(TaskDay(year: 2027, month: 8, day: 1))
        #expect(august.count == 6 && august[0][6] == TaskDay(year: 2027, month: 8, day: 1))
    }

    @Test func shiftingMonthsLandsOnTheFirst() {
        #expect(TaskMonth.getShiftedMonth(TaskDay(year: 2026, month: 12, day: 31), by: 1) == TaskDay(year: 2027, month: 1, day: 1))
        #expect(TaskMonth.getShiftedMonth(TaskDay(year: 2026, month: 3, day: 31), by: -1) == TaskDay(year: 2026, month: 2, day: 1))
        #expect(TaskMonth.getShiftedMonth(TaskDay(year: 2026, month: 1, day: 15), by: -13) == TaskDay(year: 2024, month: 12, day: 1))
    }

    @Test func tasksSitOnTheirLocalDueDayAndUndatedOnesStayApart() {
        let perth = TimeZone(secondsFromGMT: 8 * 3600)!
        let tasks = [task(1, due: "2026-12-21"), task(2), task(3, due: "2026-12-20T16:00:00Z"), task(4, due: "not a date")]
        let (days, undated) = TaskMonth.groupLinesByDay(lines(tasks).sorted { $0.task.number < $1.task.number }, timeZone: perth)
        #expect(days[TaskDay(year: 2026, month: 12, day: 21)]?.map(\.task.number) == [1, 3])
        #expect(days.count == 1)
        #expect(undated.map(\.task.number) == [2, 4])
    }

    @Test func theMonthHasOverdueFromBeforeOnlyOnThisMonthAndSubtasksOnTheirDay() {
        let tasks = [
            task(1, due: "2026-11-20"), // before the grid's first day (30 Nov): from before
            task(2, due: "2026-11-30"), // on the grid: not from before
            task(3, state: .done, due: "2026-11-01"),
            task(4),
            task(5, due: "2026-12-24"),
            task(6, due: "2026-12-26", parent: 5), // a subtask: folded in the list, on its day in the grid
        ]
        let all = pairs(tasks)
        let folded = TaskView.lines(all, all: all, show: TaskShow(closed: true), sort: .added)
        let every = TaskView.lines(all, all: all, show: TaskShow(closed: true, subtaskRows: true), sort: .added)
        let layout = TaskMonth.getLayout(month: today, every: every, lines: folded, today: today)
        #expect(layout.overdueFromBefore.map(\.task.number) == [1])
        #expect(layout.undated.map(\.task.number) == [4])
        #expect(layout.days[TaskDay(year: 2026, month: 12, day: 26)]?.map(\.task.number) == [6])
        let next = TaskMonth.getLayout(month: today.addingMonths(1), every: every, lines: folded, today: today)
        #expect(next.overdueFromBefore.isEmpty)
        // From the 24th: that day, then the later days with tasks.
        #expect(layout.listAgenda(from: TaskDay(year: 2026, month: 12, day: 24)).map(\.day.day) == [24, 26])
        #expect(layout.listAgenda(from: TaskDay(year: 2026, month: 12, day: 25)).map(\.day.day) == [25, 26])
    }

    @Test func dotsAreLateUrgentTodayThenTheRestAndAtMostThree() {
        let day = today
        let tasks = [task(1, due: day.text), task(2, priority: "urgent", due: day.text), task(3, due: day.text), task(4, due: day.text)]
        let layout = TaskMonth.getLayout(month: today, every: lines(tasks), lines: lines(tasks), today: today)
        #expect(layout.listDots(on: day, today: today) == [.urgent, .today, .today])
        let late = TaskMonth.getLayout(month: today, every: lines([task(5, priority: "urgent", due: "2026-12-17")]), lines: [], today: today)
        #expect(late.listDots(on: TaskDay(year: 2026, month: 12, day: 17), today: today) == [.late])
    }

    // MARK: Changing a task

    @Test func editsApplyAtOnceAndClosingStampsIt() {
        let t = task(1, priority: "low", due: "2026-12-20", list: "Backlog")
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let moved = t.applyingEdits(TaskStatus.upNext.listEdits(for: t) + [.priority(nil), .due("2026-12-24"), .projects(["p2"]), .tags(["a"])], at: now)
        #expect(moved.list == "Up next" && moved.state == .todo && moved.priority == nil && moved.due == "2026-12-24")
        #expect(moved.projectIds == ["p2"] && moved.projectId == "p1" && moved.tags == ["a"])
        #expect(TaskStatus.upNext.isCurrent(for: moved) && !TaskStatus.todo.isCurrent(for: moved))
        let done = t.applyingEdits(TaskEdits.listTickEdits(t), at: now)
        #expect(done.state == .done && done.closedAt != nil)
        let reopened = done.applyingEdits(TaskEdits.listTickEdits(done), at: now)
        #expect(reopened.state == .todo && reopened.closedAt == nil)
        #expect(TaskEdits.listTickEdits(t).allSatisfy(\.isTick) && !TaskEdit.state(.doing).isTick)
    }

    @Test func pickingAStatusWritesItsStateAndItsList() {
        let backlog = task(1, list: " backlog ")
        let ideas = task(2, state: .doing, list: "Ideas")
        #expect(TaskStatus.backlog.listEdits(for: ideas) == [.state(.todo), .list("Backlog")])
        #expect(TaskStatus.upNext.listEdits(for: backlog) == [.state(.todo), .list("Up next")])
        for (status, state) in [(TaskStatus.todo, PhoneTask.State.todo), (.doing, .doing), (.waiting, .waiting)] {
            #expect(status.listEdits(for: backlog) == [.state(state), .list(nil)], "off the Backlog")
            #expect(status.listEdits(for: ideas) == [.state(state)], "a list of the user's own stays")
        }
        for (status, state) in [(TaskStatus.done, PhoneTask.State.done), (.dropped, .dropped)] {
            #expect(status.listEdits(for: backlog) == [.state(state)])
        }
        // Each lands on the status picked.
        for status in TaskStatus.allCases {
            #expect(status.isCurrent(for: backlog.applyingEdits(status.listEdits(for: backlog))))
        }
    }

    @Test func aNewTasksListIsItsStatusWhenItIsOne() {
        var picks = TaskPicks()
        #expect(picks.status == nil && picks.ownList == nil)
        picks.list = .chosen("Up next")
        #expect(picks.status == .upNext && picks.ownList == nil)
        picks.list = .chosen("Ideas")
        #expect(picks.status == .todo && picks.ownList == "Ideas")
        #expect(TaskCapture.lists.allSatisfy { TaskStatus(list: $0) == nil })
    }

    @Test func thePatchHasEachFieldOnceWithNullForCleared() {
        let patch = TaskEdits.getPatch([.state(.todo), .list(nil), .priority("high"), .due(nil), .due("2026-12-21"),
                                        .projects(["p"]), .tags([]), .title("x"), .details(nil)])
        #expect(patch == ["state": .string("todo"), "list": .null, "priority": .string("high"), "due": .string("2026-12-21"),
                          "projectIds": .array([.string("p")]), "tags": .array([]), "title": .string("x"), "details": .null])
    }

    @Test func convexGetsUpdateTaskWithTheRevAndPatch() async throws {
        final class Answer: ConvexTransport {
            let calls = Mutex<[(String, [String: JSONValue])]>([])
            let reply: String
            init(_ reply: String) { self.reply = reply }
            func mutation(_ name: String, _ args: [String: JSONValue]) async throws -> Data {
                calls.withLock { $0.append((name, args)) }
                return Data(reply.utf8)
            }
            func query(_ name: String, _ args: [String: JSONValue]) async throws -> Data { Data("null".utf8) }
            func subscribe(_ name: String, _ args: [String: JSONValue]) -> AsyncThrowingStream<Data, Error> { AsyncThrowingStream { $0.finish() } }
            func connectionStates() -> AsyncStream<Bool> { AsyncStream { $0.yield(true) } }
        }
        let ok = Answer(#"{"rev":8}"#)
        #expect(try await ConvexBackend(transport: ok, token: "tb_x").updateTask(runnerId: "m", taskId: "t", rev: 7, edits: [.due(nil)]) == 8)
        let call = try #require(ok.calls.withLock { $0.first })
        #expect(call.0 == "phone:updateTask")
        #expect(call.1 == ["token": .string("tb_x"), "runnerId": .string("m"), "taskId": .string("t"), "rev": .number(7),
                           "patch": .object(["due": .null])])
        let stale = Answer("null")
        #expect(try await ConvexBackend(transport: stale, token: "tb_x").updateTask(runnerId: "m", taskId: "t", rev: 7, edits: [.due(nil)]) == nil)
    }

    @Test func theFakeAppliesEditsFromTheRightRevOnly() async throws {
        let backend = FakeBackend(turnDelay: .zero, tasks: true)
        var list = backend.allTasks(runnerId: "mac").makeAsyncIterator()
        let before = try #require(try await list.next()?.first { $0.id == "t_work1" })
        #expect(try await backend.updateTask(runnerId: "mac", taskId: before.id, rev: before.rev + 1, edits: [.due(nil)]) == nil)
        let rev = try await backend.updateTask(runnerId: "mac", taskId: before.id, rev: before.rev, edits: [.due(nil), .priority("urgent")])
        #expect(rev == before.rev + 1)
        // The list is sent again on every call, the refused one too.
        var after = before
        while after.rev == before.rev, let next = try await list.next() { after = try #require(next.first { $0.id == "t_work1" }) }
        #expect(after.due == nil && after.priority == "urgent" && after.rev == before.rev + 1)
    }

    @Test func theFakesBadgeIsItsPressingCount() async throws {
        let now = Date()
        let backend = FakeBackend(now: now, turnDelay: .zero, tasks: true)
        var list = backend.allTasks(runnerId: "mac").makeAsyncIterator()
        let tasks = try #require(try await list.next())
        var runners = backend.runners().makeAsyncIterator()
        let badge = try #require(try await runners.next()?.first?.taskBadge)
        let counts = TaskFilters.countOpenTasks(pairs(tasks), filters: [.pressing], today: TaskDay(date: now))
        #expect(badge.count == counts[.pressing])
        #expect(badge.tone == "red")
    }

    /// docs/protocol/task-workspace.md, "The Tasks badge": the views' pills (API 164).
    @Test func theViewsBadgesDecodeAndStackRedAmberBlue() throws {
        let json = #"[{"runnerId":"m","name":"Mac","lastSeenAt":"2026-12-21T00:00:00.000Z","taskWorkspace":true,"taskBadge":{"count":3,"tone":"red"},"taskBadges":[{"color":"blue","count":5,"view":"Needs you","new":1},{"color":"green","count":1,"view":"G"},{"color":"red","count":2,"view":"Overdue"},{"color":"amber","count":0,"view":"None"}]},{"runnerId":"o","name":"Old","lastSeenAt":"2026-12-21T00:00:00.000Z","taskBadge":{"count":1,"tone":"amber"}}]"#
        let runners = try JSONDecoder().decode([PhoneRunner].self, from: Data(json.utf8))
        let pills = PhoneTaskBadgeCount.pills(try #require(runners[0].taskBadges))
        #expect(pills.map(\.color) == ["red", "blue"])
        #expect(PhoneTaskBadgeCount.spoken(pills) == "2 in Overdue, 5 in Needs you")
        #expect(runners[1].taskBadges == nil)
        #expect(PhoneTaskBadgeCount.pills([]).isEmpty)
    }
}
