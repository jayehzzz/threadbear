import SwiftUI
import ThreadbearKit

/// A task's due date in a few taps: Today, Tomorrow, the coming Monday,
/// Next week, a day from the calendar, or none. From a row's swipe, its
/// menu's Pick a day and the open task's Due chip.
struct TaskDueSheet: View {
    let task: PhoneTask
    let today: TaskDay
    let pick: (String?) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var picking = false
    @State private var date = Date()

    var body: some View {
        let current = TaskDates.findDueDay(task.due)
        List {
            Section {
                ForEach(TaskDates.listDuePicks(today: today), id: \.title) { p in
                    row(p.title, detail: p.day.shortTitle, chosen: current == p.day) { choose(p.day.text) }
                }
                row("Pick a day", detail: "Calendar", chosen: false) {
                    withAnimation(.snappy) { picking.toggle() }
                }
                if picking {
                    DatePicker("Due", selection: $date, displayedComponents: .date)
                        .datePickerStyle(.graphical)
                    Button("Set \(TaskDay(date: date).mediumTitle)") { choose(TaskDay(date: date).text) }
                        .font(.body.weight(.semibold))
                }
                Button("No due date", role: .destructive) { choose(nil) }
                    .disabled(task.due == nil)
                    .frame(minHeight: 36)
            } header: {
                Text(task.title)
                    .font(.title2.bold())
                    .foregroundStyle(.primary)
                    .textCase(nil)
                    .lineLimit(2)
                    .padding(.bottom, 6)
                    .accessibilityAddTraits(.isHeader)
            }
        }
        .listStyle(.plain)
        .padding(.top, 16)
        .presentationDetents(picking ? [.large] : [.medium, .large])
        .presentationDragIndicator(.visible)
        .onAppear {
            date = current?.getStartDate() ?? Date()
            if ProcessInfo.processInfo.arguments.contains("-ThreadbearTaskDuePicking") { picking = true }
        }
    }

    private func row(_ title: String, detail: String, chosen: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                Text(title).foregroundStyle(.primary)
                Spacer()
                if chosen { Image(systemName: "checkmark").foregroundStyle(Color.accentColor) }
                Text(detail).foregroundStyle(.secondary)
            }
            .frame(minHeight: 36)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(title), \(detail)")
        .accessibilityAddTraits(chosen ? .isSelected : [])
    }

    private func choose(_ due: String?) {
        if due != task.due { pick(due) }
        dismiss()
    }
}
