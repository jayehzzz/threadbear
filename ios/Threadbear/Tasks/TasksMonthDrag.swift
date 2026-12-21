import CoreTransferable
import SwiftUI
import ThreadbearKit

// Dragging a task onto a day in the Month, or onto "no due date", to change
// its due date. All of it is here and in the two `.modifier` lines in
// TasksMonthLayout.swift, so it comes out cleanly: the swipe's and the
// menu's Due do the same without a drag.

/// A task on its way to a day: its id, as text with a prefix so nothing
/// else dropped there is taken for one.
struct TaskDragItem: Transferable {
    static let prefix = "threadbear-task:"
    let taskId: String

    static var transferRepresentation: some TransferRepresentation {
        ProxyRepresentation(exporting: { Self.prefix + $0.taskId }, importing: { (text: String) in
            guard text.hasPrefix(Self.prefix) else { throw CocoaError(.coderReadCorrupt) }
            return TaskDragItem(taskId: String(text.dropFirst(Self.prefix.count)))
        })
    }
}

/// Lets a row be picked up (held, then moved: a hold without moving is its menu).
struct TaskDragSource: ViewModifier {
    let task: PhoneTask
    let enabled: Bool

    func body(content: Content) -> some View {
        if enabled {
            content.draggable(TaskDragItem(taskId: task.id)) {
                Text(task.title)
                    .font(.body)
                    .lineLimit(2)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            }
        } else {
            content
        }
    }
}

/// Somewhere a task can be dropped to set its due date (nil clears it),
/// lit up while one's over it.
struct DueDropTarget: ViewModifier {
    let due: String?
    let enabled: Bool
    let store: TasksStore
    let actions: TaskActions
    @Binding var targeted: Bool

    func body(content: Content) -> some View {
        if enabled {
            content.dropDestination(for: TaskDragItem.self) { items, _ in
                guard let id = items.first?.taskId, let task = store.findTask(id) else { return false }
                if task.due != due { actions.change(task, [.due(due)]) }
                return true
            } isTargeted: { on in
                // Only on a real change: it's told on every update.
                if targeted != on { targeted = on }
            }
        } else {
            content
        }
    }
}
