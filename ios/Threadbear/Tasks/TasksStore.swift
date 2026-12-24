import Foundation
import Observation
import ThreadbearKit

/// How the Tasks page lays its tasks out, kept under the Mac's names
/// (desktop/core/src/task_calendar.rs, `TaskLayout`); the phone calls them
/// List, Board and Month.
enum TasksLayout: String, CaseIterable, Identifiable {
    case list, columns, calendar

    var id: String { rawValue }

    var title: String {
        switch self {
        case .list: "List"
        case .columns: "Board"
        case .calendar: "Month"
        }
    }

    var symbol: String {
        switch self {
        case .list: "list.bullet"
        case .columns: "rectangle.split.3x1"
        case .calendar: "calendar"
        }
    }

    /// `-ThreadbearTasksLayout list|board|month` (or the kept names).
    init?(argument: String) {
        switch argument {
        case "list": self = .list
        case "board", "columns": self = .columns
        case "month", "calendar": self = .calendar
        default: return nil
        }
    }
}

/// What the Month lists in place of its days: one of the two buttons under the grid.
enum MonthPanel: Equatable { case overdueFromBefore, undated }

/// One heading's rows, folds applied.
struct TaskSectionRows: Identifiable {
    var section: TaskSection
    var rows: [TaskViewRow]
    var id: String { section.key }
}

/// The Tasks page's tasks and everything drawn from them. The lists are
/// worked out again only when the tasks, a choice or the day changes, not
/// on every redraw. A change shows at once (`change`) and is put back with
/// the reason if the server turns it down.
@Observable @MainActor
final class TasksStore {
    // MARK: What it's given

    private(set) var serverTasks: [PhoneTask]?
    /// The runner the tasks are from.
    private(set) var runnerId: String?
    /// Why the tasks couldn't be read.
    private(set) var loadNote: String?
    /// Why the last change was put back. Cleared after a while by the page.
    var editNote: String?

    /// The chip picked, as remembered; `activeFilter` is what it comes to
    /// with the saved views there are.
    var filter: TaskFilter { didSet { save(filter.storageKey, "taskFilter"); recompute() } }
    /// The Mac's saved views (nil: it has synced none). With them the chips
    /// are All, then each view, in place of the fixed ones. Read only here.
    var savedViews: [SavedTaskView]? { didSet { if savedViews != oldValue { adoptViews() } } }
    var layout: TasksLayout { didSet { save(layout.rawValue, "taskLayout") } }
    var sort: TaskSort { didSet { save(sort.rawValue, "taskSort"); recompute() } }
    var group: TaskGroup { didSet { save(group.rawValue, "taskGroup"); recompute() } }
    var showClosed: Bool { didSet { save(showClosed, "taskShowClosed"); recompute() } }
    var subtaskRows: Bool { didSet { save(subtaskRows, "taskSubtaskRows"); recompute() } }
    var agentAdded: Bool { didSet { save(agentAdded, "taskAgentAdded"); recompute() } }
    var query = "" { didSet { if query != oldValue { recompute() } } }
    /// Tasks with their subtasks unfolded, and the quiet lines opened.
    var unfolded: Set<String> = [] { didSet { recomputeRows() } }
    var today: TaskDay { didSet { if today != oldValue { recompute() } } }
    /// What each thread is doing, for its tasks' status.
    var threadLive: [String: TaskThreadLive] = [:] { didSet { if threadLive != oldValue { recompute() } } }
    /// The runner's projects, by name.
    var projects: [ProjectName] = [] { didSet { if projects != oldValue { recompute() } } }
    /// From backend API 155 anything can change; before, only ticking off.
    var canEdit = false
    /// The open tasks an agent says it finished, by task, with the thread
    /// whose Done card it waits on (the runner's heartbeat, backend API 161).
    var agentFinished: [String: String] = [:] {
        didSet {
            guard agentFinished != oldValue else { return }
            settling.formIntersection(agentFinished.keys)
            recomputeInbox()
        }
    }
    /// From 161 the user can say one isn't finished; before, only a new status settles it.
    var canSettle = false
    /// Said isn't finished here, till the runner's list drops it.
    private(set) var settling: Set<String> = []

    /// The threads in the Inbox, for the tasks it lists over them; nil on the
    /// Tasks page, and with no view ticked for it.
    var inboxThreads: Set<String>? { didSet { if inboxThreads != oldValue { recomputeInbox() } } }

    // Month
    /// The first of the month shown.
    var month: TaskDay { didSet { if month != oldValue { recomputeMonth() } } }
    var selectedDay: TaskDay
    var monthPanel: MonthPanel?

    // MARK: What it works out

    private(set) var tasksById: [String: PhoneTask] = [:]
    private(set) var all: [TaskView.Pair] = []
    private(set) var counts: [TaskFilter: Int] = [:]
    private(set) var projectCounts: [String: Int] = [:]
    private(set) var lines: [TaskLine] = []
    private(set) var sections: [TaskSectionRows] = []
    /// Done and dropped ones the switch hides.
    private(set) var hiddenClosedCount = 0
    private(set) var columns: [TaskBoardColumn] = []
    private(set) var monthLayout: TaskMonthLayout?
    /// The Inbox's tasks, most pressing first (InboxTasks).
    private(set) var inboxTasks: [TaskView.Pair] = []

    struct ProjectName: Equatable, Identifiable {
        var id: String
        var title: String
    }

    private var show: TaskShow { TaskShow(closed: showClosed, subtaskRows: subtaskRows, agentAdded: agentAdded) }
    var isCustomized: Bool { sort != .added || group != TaskGroup.none || show != TaskShow() }
    var openCount: Int { counts[activeFilter] ?? 0 }

    var activeFilter: TaskFilter { filter.resolve(views: savedViews) }
    /// The saved view picked, if one is.
    var activeView: SavedTaskView? { activeFilter.findView(in: savedViews) }
    var chips: [TaskFilter] { TaskFilter.listChips(views: savedViews) }
    /// A saved view's own sort and grouping hold while it's picked, as on the Mac.
    var shownSort: TaskSort { activeView?.sort ?? sort }
    var shownGroup: TaskGroup { activeView?.group ?? group }
    private var shownShow: TaskShow { show.applying(activeView) }

    func title(of chip: TaskFilter) -> String {
        chip.findView(in: savedViews)?.name ?? chip.title
    }

    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private var ready = false
    @ObservationIgnored private var everyLines: [TaskLine] = []

    init(defaults: UserDefaults = .standard, now: Date = .now) {
        self.defaults = defaults
        filter = TaskFilter(storageKey: defaults.string(forKey: "taskFilter") ?? "all")
        layout = TasksLayout(rawValue: defaults.string(forKey: "taskLayout") ?? "") ?? .list
        sort = TaskSort(rawValue: defaults.string(forKey: "taskSort") ?? "") ?? .added
        group = TaskGroup(rawValue: defaults.string(forKey: "taskGroup") ?? "") ?? TaskGroup.none
        showClosed = defaults.bool(forKey: "taskShowClosed")
        subtaskRows = defaults.bool(forKey: "taskSubtaskRows")
        agentAdded = defaults.object(forKey: "taskAgentAdded") as? Bool ?? true
        let day = TaskDay(date: now)
        today = day
        month = TaskMonth.getMonthStart(day)
        selectedDay = day
        ready = true
    }

    private func save(_ value: Any, _ key: String) { defaults.set(value, forKey: key) }

    /// A new list of views: a choice it no longer has falls back (to All, or
    /// Pressing to its view) and is remembered so. With no list yet, the
    /// remembered one waits, as the list may still be on its way.
    private func adoptViews() {
        let resolved = filter.resolve(views: savedViews)
        if savedViews != nil, resolved != filter {
            filter = resolved
        } else {
            recompute()
        }
    }

    func findTask(_ id: String) -> PhoneTask? { tasksById[id] }

    func listSubtasks(of task: PhoneTask) -> [PhoneTask] {
        let showClosed = showClosed
        let subtasks: [PhoneTask] = all.map(\.task).filter { (child: PhoneTask) -> Bool in
            guard child.parentId == task.id, child.projectId == task.projectId else { return false }
            return showClosed || child.state != .dropped
        }
        return subtasks.sorted { (a: PhoneTask, b: PhoneTask) -> Bool in
            if a.order != b.order { return a.order < b.order }
            return a.number < b.number
        }
    }

    func getStatus(_ task: PhoneTask) -> TaskStatus {
        ProjectTasks.status(task) { [threadLive] in threadLive[$0] }
    }

    func getNeedsYou(_ task: PhoneTask) -> Bool {
        ProjectTasks.needsYou(task) { [threadLive] in threadLive[$0] }
    }

    // MARK: Following the runner

    /// Reads the runner's tasks live until cancelled.
    func follow(_ backend: any Backend, runnerId: String) async {
        if self.runnerId != runnerId {
            self.runnerId = runnerId
            serverTasks = nil
            pending = [:]
            ownSteps = [:]
            recompute()
        }
        loadNote = nil
        do {
            for try await list in backend.allTasks(runnerId: runnerId) {
                guard !Task.isCancelled else { return }
                serverTasks = list
                prune()
                recompute()
            }
        } catch {
            guard !Task.isCancelled else { return }
            loadNote = error.localizedDescription
            if serverTasks == nil { serverTasks = [] }
            recompute()
        }
    }

    // MARK: Changing a task

    private struct PendingEdit {
        var id = UUID()
        var edits: [TaskEdit]
        /// The rev of the copy it was made on: a sheet left open while
        /// another device changed the task sends from it, and is refused
        /// rather than writing over that change.
        var baseRev: Int
        /// The rev the server answered with; shown until the list has it.
        var landedRev: Int?
    }

    @ObservationIgnored private var pending: [String: [PendingEdit]] = [:]
    /// Each task's changes go one after another, each from the rev the last one made.
    @ObservationIgnored private var chains: [String: Task<Void, Never>] = [:]
    /// Each task's changes from here that landed, by the rev each went from
    /// to the rev it made. A change goes from the rev it was made on, moved
    /// on only through these, so one made before an earlier one landed still
    /// goes, and one made on a copy another device has since changed doesn't.
    @ObservationIgnored private var ownSteps: [String: [Int: Int]] = [:]
    /// Ticked off just now: kept in sight a moment, ticked, before going.
    private var lingering: Set<String> = []

    /// Shows the change at once and sends it.
    func change(_ task: PhoneTask, _ edits: [TaskEdit], backend: (any Backend)?) {
        guard let backend, let runnerId, !edits.isEmpty else { return }
        guard canEdit || edits.allSatisfy(\.isTick) else { return }
        let entry = PendingEdit(edits: edits, baseRev: task.rev)
        pending[task.id, default: []].append(entry)
        // A new status settles "Agent finished": gone now, not when the
        // runner's next heartbeat says so (put back if the change is).
        if agentFinished[task.id] != nil, edits.contains(where: { if case .state(_) = $0 { true } else { false } }) {
            settling.insert(task.id)
        }
        if edits.contains(where: { if case let .state(s) = $0 { s == .done || s == .dropped } else { false } }), !shownShow.closed {
            lingering.insert(task.id)
            Task {
                try? await Task.sleep(for: .milliseconds(1400))
                lingering.remove(task.id)
                recompute()
            }
        }
        recompute()
        let previous = chains[task.id]
        let canEdit = canEdit
        chains[task.id] = Task {
            await previous?.value
            await send(entry.id, taskId: task.id, runnerId: runnerId, backend: backend, canEdit: canEdit)
        }
    }

    /// Whether the row says "Agent finished": an open task the runner lists,
    /// with no new status on its way from here (any status settles it).
    func isAgentFinished(_ task: PhoneTask) -> Bool {
        !task.isClosed && agentFinished[task.id] != nil && !settling.contains(task.id)
    }

    /// The status it already has, picked again: the user says it isn't
    /// finished, as on the Mac. The runner drops its note; the mark goes at once.
    func notFinished(_ task: PhoneTask, backend: (any Backend)?) {
        guard canSettle, let backend, let threadId = agentFinished[task.id], !settling.contains(task.id) else { return }
        settling.insert(task.id)
        Task {
            do {
                _ = try await backend.update(threadId: threadId, change: .taskNotFinished(taskId: task.id))
            } catch {
                settling.remove(task.id)
                editNote = error.localizedDescription
            }
        }
    }

    func tick(_ task: PhoneTask, backend: (any Backend)?) {
        change(task, TaskEdits.listTickEdits(task), backend: backend)
    }

    private func send(_ entryId: UUID, taskId: String, runnerId: String, backend: any Backend, canEdit: Bool) async {
        guard let entry = pending[taskId]?.first(where: { $0.id == entryId }) else { return }
        var rev = entry.baseRev
        while let next = ownSteps[taskId]?[rev], next > rev { rev = next }
        do {
            let answer: Int?
            if canEdit {
                answer = try await backend.updateTask(runnerId: runnerId, taskId: taskId, rev: rev, edits: entry.edits)
            } else {
                let done = entry.edits.contains { $0 == .state(.done) }
                answer = try await backend.setTaskState(runnerId: runnerId, taskId: taskId, rev: rev, done: done)
            }
            guard let answer else {
                // Every change after it too: one made while it was on its
                // way was made on top of it (a tag list, say).
                putBack(taskId, note: "That task changed on another device. Here's how it is now.")
                return
            }
            if let i = pending[taskId]?.firstIndex(where: { $0.id == entryId }) { pending[taskId]?[i].landedRev = answer }
            ownSteps[taskId, default: [:]][rev] = answer
            prune()
            recompute()
        } catch {
            putBack(taskId, note: error.localizedDescription)
        }
    }

    /// Every change to the task still on its way goes: the list shows it as
    /// the server has it.
    private func putBack(_ taskId: String, note: String) {
        pending[taskId] = nil
        settling.remove(taskId)
        lingering.remove(taskId)
        editNote = note
        recompute()
    }

    /// Drops the changes the list now has.
    private func prune() {
        guard let serverTasks else { return }
        for t in serverTasks {
            guard var list = pending[t.id] else { continue }
            list.removeAll { ($0.landedRev ?? .max) <= t.rev }
            pending[t.id] = list.isEmpty ? nil : list
        }
    }

    // MARK: Working it out

    private func recompute() {
        guard ready else { return }
        let shown = (serverTasks ?? []).map { t in
            (pending[t.id] ?? []).reduce(t) { $0.applyingEdits($1.edits) }
        }
        var byId: [String: PhoneTask] = [:]
        for t in shown { byId[t.id] = t }
        tasksById = byId
        let live = threadLive
        let pair: (PhoneTask, PhoneTask) -> TaskView.Pair = { t, from in
            (t, ProjectTasks.status(from) { live[$0] }, ProjectTasks.needsYou(from) { live[$0] })
        }
        all = shown.map { t in
            // Just ticked off: still in its place for a moment, ticked.
            if lingering.contains(t.id), t.isClosed, let was = serverTasks?.first(where: { $0.id == t.id }), !was.isClosed {
                return pair(t, was)
            }
            return pair(t, t)
        }
        let filter = activeFilter
        let views = savedViews ?? []
        let now = Date.now
        counts = TaskFilters.countOpenTasks(all, filters: chips + (filter.projectId == nil ? [] : [filter]), today: today,
                                            views: views, now: now)
        var perProject: [String: Int] = [:]
        for (t, s, _) in all where !s.isClosed {
            for id in TaskView.memberships(t) { perProject[id, default: 0] += 1 }
        }
        projectCounts = perProject
        let today = today
        let query = query
        let matching = all.filter {
            filter.matches($0.task, status: $0.status, needsYou: $0.needsYou, today: today, views: views, now: now) && TaskFilters.matchesSearch($0.task, query: query)
        }
        let show = shownShow
        lines = TaskView.lines(matching, all: all, show: show, sort: shownSort)
        var every = show
        every.subtaskRows = true
        everyLines = TaskView.lines(matching, all: all, show: every, sort: shownSort)
        hiddenClosedCount = show.closed ? 0 : matching.filter { $0.status.isClosed }.count
        columns = TaskFilters.listBoardColumns(lines)
        recomputeRows()
        recomputeMonth()
        recomputeInbox()
    }

    private func recomputeInbox() {
        guard ready else { return }
        guard let inboxThreads else {
            if !inboxTasks.isEmpty { inboxTasks = [] }
            return
        }
        inboxTasks = InboxTasks.list(views: savedViews ?? [], tasks: all, finished: agentFinished, inbox: inboxThreads, now: .now)
    }

    private func recomputeRows() {
        guard ready else { return }
        let names = projects.map { (id: $0.id, title: $0.title) }
        let show = shownShow
        sections = TaskView.sections(lines, group: shownGroup, projects: names).map { section in
            TaskSectionRows(section: section, rows: TaskView.rows(section.lines, all: all, unfolded: unfolded, show: show, now: .now))
        }
    }

    private func recomputeMonth() {
        guard ready else { return }
        monthLayout = TaskMonth.getLayout(month: month, every: everyLines, lines: lines, today: today)
    }

    // MARK: Month

    func showMonth(by count: Int) {
        month = TaskMonth.getShiftedMonth(month, by: count)
        selectedDay = month == TaskMonth.getMonthStart(today) ? today : month
        monthPanel = nil
    }

    func showToday() {
        month = TaskMonth.getMonthStart(today)
        selectedDay = today
        monthPanel = nil
    }

    func projectTitle(_ id: String) -> String {
        projects.first { $0.id == id }?.title ?? "Archived project"
    }
}
