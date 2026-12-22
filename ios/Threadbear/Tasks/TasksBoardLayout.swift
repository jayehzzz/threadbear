import SwiftUI
import ThreadbearKit

/// The Board: one status column a screen, the next one peeking in, swiped
/// between or picked from the tabs above. No swipes on the cards (they'd
/// fight the paging and the back swipe): tap one to open it, hold for its menu.
struct TasksBoardLayout: View {
    let store: TasksStore
    let actions: TaskActions
    @State private var shownColumn: String?

    var body: some View {
        let columns = store.columns
        let current = columns.contains { $0.id == shownColumn } ? shownColumn : columns.first?.id
        VStack(spacing: 8) {
            tabs(columns, current: current)
            ScrollView(.horizontal) {
                LazyHStack(spacing: 12) {
                    ForEach(columns) { column in
                        columnView(column)
                            .containerRelativeFrame(.horizontal) { width, _ in max(200, width - 44) }
                            .id(column.id)
                    }
                }
                .scrollTargetLayout()
            }
            .scrollTargetBehavior(.viewAligned)
            .scrollPosition(id: $shownColumn)
            .contentMargins(.horizontal, 16, for: .scrollContent)
            .scrollIndicators(.hidden)
        }
        .overlay {
            if columns.isEmpty {
                Text("No tasks here").foregroundStyle(.secondary)
            }
        }
    }

    private func tabs(_ columns: [TaskBoardColumn], current: String?) -> some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                HStack(spacing: 18) {
                    ForEach(columns) { column in
                        let on = column.id == current
                        Button {
                            withAnimation(.snappy) { shownColumn = column.id }
                        } label: {
                            VStack(spacing: 5) {
                                HStack(spacing: 5) {
                                    Text(column.title).fontWeight(on ? .semibold : .regular)
                                    Text("\(column.lines.count)").foregroundStyle(.secondary).monospacedDigit()
                                }
                                .foregroundStyle(column.title == "Needs you" ? AnyShapeStyle(Look.needsYou) : on ? AnyShapeStyle(.primary) : AnyShapeStyle(.secondary))
                                Capsule().fill(on ? Color.primary : .clear).frame(height: 2.5)
                            }
                            .fixedSize()
                            .frame(minHeight: 40)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .id(column.id)
                        .accessibilityLabel("\(column.title), \(column.lines.count)")
                        .accessibilityAddTraits(on ? .isSelected : [])
                    }
                }
                .padding(.horizontal, 16)
            }
            .scrollIndicators(.hidden)
            .onChange(of: current) { _, id in
                guard let id else { return }
                withAnimation { proxy.scrollTo(id, anchor: .center) }
            }
        }
        .font(.body)
    }

    private func columnView(_ column: TaskBoardColumn) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                Self.columnMark(column.title)
                Text(column.title).font(.headline)
                Text("\(column.lines.count)").foregroundStyle(.secondary).monospacedDigit()
            }
            .padding(.horizontal, 14)
            .padding(.top, 14)
            .padding(.bottom, 10)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            ScrollView {
                LazyVStack(spacing: 8) {
                    ForEach(column.lines, id: \.task.id) { line in card(line) }
                }
                .padding(.horizontal, 8)
                .padding(.bottom, 12)
            }
            .contentMargins(.bottom, 90, for: .scrollContent)
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .background(Color(.secondarySystemBackground).opacity(0.7), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
    }

    /// The column's status circle, as its tasks have it.
    @ViewBuilder static func columnMark(_ title: String) -> some View {
        Group {
            switch title {
            case "In progress": Image(systemName: "circle.lefthalf.filled").foregroundStyle(Color.accentColor)
            case "Needs you": Image(systemName: "questionmark.circle").foregroundStyle(Look.needsYou)
            case "Waiting": Image(systemName: "circle.dashed").foregroundStyle(.yellow)
            case "Done": Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
            case "Dropped": Image(systemName: "xmark.circle").foregroundStyle(.secondary)
            case "Backlog": Image(systemName: "tray").foregroundStyle(.secondary)
            case "Up next": Image(systemName: "arrow.up.circle").foregroundStyle(.secondary)
            default: Image(systemName: "circle").foregroundStyle(.secondary)
            }
        }
        .font(.title3)
        .accessibilityHidden(true)
    }

    private func card(_ line: TaskLine) -> some View {
        let t = line.task
        return Button { actions.open(t) } label: {
            TaskRowLabel(line: line, actions: actions, projectTitle: store.projectTitle)
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .background(Color(.tertiarySystemBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(.plain)
        .contextMenu { TaskMenuItems(task: t, actions: actions) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(t.title)
        .accessibilityValue(TaskQuietLine.spoken(line, today: actions.today, projectTitle: store.projectTitle, finished: actions.finished(line.task)))
        .accessibilityHint("Opens the task")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { actions.open(t) }
        .accessibilityAction(named: t.isClosed ? "Reopen" : "Mark done") { actions.tick(t) }
        .accessibilityAction(named: "More") { actions.showMore(t) }
    }
}
