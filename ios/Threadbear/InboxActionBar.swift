import SwiftUI
import ThreadbearKit

/// Inbox shortcuts open the existing sheets or push Settings. None stays
/// selected. They share one glass bar on the left, and New is its own round
/// button at the right, where Mail and Notes put compose (Mike picked A,
/// review 34f32d25, 19 Dec 2026, over the raised New of the day before): with
/// Tasks on it's a menu of New thread and New task.
struct InboxActionBar: View {
    @Environment(AppModel.self) private var model
    let settings: () -> Void
    let tasks: () -> Void
    let projects: () -> Void
    let newThread: () -> Void
    let newTask: () -> Void

    /// The bar and New are the same height, so they read as one row. The
    /// Tasks page's bar (TasksThumbBar) is too.
    static let height: CGFloat = 62

    var body: some View {
        let tasked = model.runners.filter { $0.taskWorkspace == true }
        let hasTasks = !tasked.isEmpty
        // On the runner the Tasks page opens on (Tasks/TasksPage.swift): the
        // main Mac, else the first. A pill per saved view holding a badge
        // colour (API 164), else from a runner before, open tasks overdue,
        // due today or urgent (API 148).
        let shown = tasked.first { $0.main == true } ?? tasked.first
        let pills = shown?.taskBadges.map(PhoneTaskBadgeCount.pills)
        let pressing = shown?.taskBadge?.count ?? 0
        let late = shown?.taskBadge?.tone == "red"
        HStack(spacing: 0) {
            // Each shortcut takes up to a third of the bar, so all three fill
            // it and one or two leave a gap before New rather than stretching.
            HStack(spacing: 0) {
                shortcut("Settings", symbol: "gearshape", action: settings)
                if hasTasks {
                    shortcut("Tasks", symbol: "checklist", count: pressing, late: late, pills: pills, action: tasks)
                        .accessibilityHint("Your tasks, without starting a thread")
                }
                if model.hasProjectTasks {
                    shortcut("Projects", symbol: "square.stack", action: projects)
                        .accessibilityHint("Each project's State and tasks")
                }
            }
            .padding(.horizontal, 5)
            .frame(height: Self.height)
            .modifier(InboxBarBackground())
            // The bar takes the width it wants before the gap gets any.
            .layoutPriority(1)
            Spacer(minLength: 10)
            NewButton(hasTasks: hasTasks, newThread: newThread, newTask: newTask)
        }
        .frame(maxWidth: 380)
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
    }

    private func shortcut(_ title: String, symbol: String, count: Int = 0, late: Bool = false, pills: [PhoneTaskBadgeCount]? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 3) {
                Image(systemName: symbol)
                    .font(.title2)
                    .frame(height: 26)
                    .overlay(alignment: .topTrailing) {
                        // The Tasks count: red when a task is overdue, else amber.
                        // It hangs off a point at the symbol's top right corner,
                        // up and to the right, so it starts at the symbol's edge
                        // and grows away from it and never covers it. At its own
                        // size: the symbol's width cut "99+" short.
                        if let pills {
                            // The views' pills, stacked red, amber, blue down
                            // from the same point, a little over each other,
                            // drawn over the label's end rather than moving it.
                            if !pills.isEmpty {
                                Color.clear
                                    .frame(width: 0, height: 0)
                                    .overlay(alignment: .topLeading) {
                                        VStack(alignment: .leading, spacing: -5) {
                                            ForEach(pills, id: \.color) { pill in
                                                Self.pill(pill.count, fill: Self.fill(pill.color), dark: pill.color == "amber")
                                            }
                                        }
                                        .fixedSize()
                                        .offset(x: 1, y: -7)
                                    }
                                    .accessibilityHidden(true)
                            }
                        } else if count > 0 {
                            Color.clear
                                .frame(width: 0, height: 0)
                                .overlay(alignment: .bottomLeading) {
                                    Self.pill(count, fill: late ? Color.red : Color.orange, dark: !late)
                                        .fixedSize()
                                        .offset(x: 1, y: 11)
                                }
                                .accessibilityHidden(true)
                        }
                    }
                Text(title)
                    .font(.caption2.weight(.medium))
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
            }
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .frame(maxWidth: 100, minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityValue(pills.map(PhoneTaskBadgeCount.spoken) ?? (count > 0 ? "\(count) overdue, due today or urgent" : ""))
        .accessibilityShowsLargeContentViewer { Label(title, systemImage: symbol) }
    }
}

extension InboxActionBar {
    /// One count pill: white on red and blue, black on amber, as the Mac's.
    static func pill(_ count: Int, fill: Color, dark: Bool) -> some View {
        Text(count > 99 ? "99+" : "\(count)")
            .font(.caption2.weight(.semibold))
            .monospacedDigit()
            .foregroundStyle(dark ? Color.black : Color.white)
            .padding(.horizontal, 5)
            .frame(minWidth: 18, minHeight: 18)
            .background(fill, in: Capsule())
    }

    /// A badge colour's fill: blue is the system blue, never the accent.
    static func fill(_ color: String) -> Color {
        switch color {
        case "red": .red
        case "amber": .orange
        default: .blue
        }
    }
}

/// The bar's glass capsule, also under the Tasks page's layout switch.
struct InboxBarBackground: ViewModifier {
    @ViewBuilder func body(content: Content) -> some View {
        if #available(iOS 26, *) {
            content.glassEffect(.regular, in: Capsule())
        } else {
            content
                .background(.regularMaterial, in: Capsule())
                .shadow(color: .black.opacity(0.14), radius: 10, y: 3)
        }
    }
}

/// A fixed field above the list so pulling down still reveals the bear.
/// Keep Cancel available after dismissing the keyboard with a query.
struct InboxSearchField: View {
    @Binding var query: String
    @FocusState.Binding var focused: Bool

    var body: some View {
        HStack(spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .accessibilityHidden(true)
                TextField("Search", text: $query)
                    .focused($focused)
                    .accessibilityAddTraits(.isSearchField)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .onSubmit { focused = false }
                if !query.isEmpty {
                    Button {
                        query = ""
                        focused = true
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.secondary)
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("Clear search")
                }
            }
            .padding(.leading, 16)
            .padding(.trailing, query.isEmpty ? 16 : 0)
            .frame(minHeight: 48)
            .contentShape(Capsule())
            .onTapGesture { focused = true }
            .modifier(InboxBarBackground())
            if focused || !query.isEmpty {
                Button {
                    focused = false
                    query = ""
                } label: {
                    Image(systemName: "xmark")
                        .frame(width: 48, height: 48)
                        .contentShape(Circle())
                }
                .accessibilityLabel("Cancel search")
                .modifier(InboxBarBackground())
            }
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 20)
        .padding(.vertical, 6)
    }
}

/// New, beside the bar: a round button in the accent colour, the bar's height.
/// A menu of New thread and New task when this Mac has Tasks on, else New
/// thread at once. The glass goes on the menu or button itself, not inside its
/// label, and nothing offsets it, so what's drawn is what takes the tap.
struct NewButton: View {
    let hasTasks: Bool
    let newThread: () -> Void
    let newTask: () -> Void

    var body: some View {
        Group {
            if hasTasks {
                Menu {
                    Button("New thread", systemImage: "square.and.pencil", action: newThread)
                    Button("New task", systemImage: "checklist", action: newTask)
                } label: { Self.face }
                .menuOrder(.fixed)
                .accessibilityHint("Start a thread or save a task")
            } else {
                Button(action: newThread) { Self.face }
                    .accessibilityHint("Start a thread")
            }
        }
        .buttonStyle(.plain)
        .modifier(NewButtonBackground())
        .accessibilityLabel("New")
        .accessibilityShowsLargeContentViewer { Label("New", systemImage: "plus") }
    }

    /// The plus, the size of the bar; the Tasks page's New uses it too.
    static var face: some View {
        Image(systemName: "plus")
            .font(.system(size: 26, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: InboxActionBar.height, height: InboxActionBar.height)
            .contentShape(Circle())
    }
}

/// The round accent glass under New, here and on the Tasks page.
struct NewButtonBackground: ViewModifier {
    @ViewBuilder func body(content: Content) -> some View {
        if #available(iOS 26, *) {
            content.glassEffect(.regular.tint(Color.accentColor).interactive(), in: Circle())
        } else {
            content
                .background(Color.accentColor, in: Circle())
                .shadow(color: .black.opacity(0.14), radius: 10, y: 3)
        }
    }
}
