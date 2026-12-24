import SwiftUI
import ThreadbearKit
import UIKit

/// A task's status as its mark, the same shapes as the Mac's: Backlog a
/// dotted ring, To do a plain one, Up next one with a dot, In progress three
/// quarters of one turning, Waiting one with pause bars.
struct TaskStatusMark: View {
    let status: TaskStatus
    var size: CGFloat = 20
    /// Off where it's a picture of the status and not a task under way (a
    /// menu, the activity).
    var turns = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// The shapes are drawn on a grid of 14.
    private var u: CGFloat { size / 14 }

    var body: some View {
        ZStack {
            switch status {
            case .backlog: ring(.secondary, dash: [1.6 * u, 1.9 * u])
            case .todo: ring(.secondary)
            case .upNext:
                ring(.secondary)
                Circle().fill(.secondary).frame(width: 4.2 * u)
            case .doing:
                if turns, !reduceMotion {
                    TurningRing(diameter: 11.2 * u, lineWidth: 1.9 * u)
                } else {
                    Circle().trim(from: 0, to: 0.75)
                        .stroke(Color.accentColor, style: StrokeStyle(lineWidth: 1.9 * u, lineCap: .round))
                        .frame(width: 11.2 * u)
                }
            case .waiting:
                ring(.accentColor)
                HStack(spacing: 1.4 * u) {
                    ForEach(0..<2, id: \.self) { _ in Capsule().frame(width: 1.4 * u, height: 5.4 * u) }
                }
                .foregroundStyle(Color.accentColor)
            case .done:
                Circle().fill(Self.done).frame(width: 12.8 * u)
                line([(4.3, 7.2), (6.2, 9.1), (9.8, 5.1)])
            case .dropped:
                Circle().fill(Color(white: 0.4)).frame(width: 12.8 * u)
                line([(4.5, 7), (9.5, 7)])
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private static let done = Color(red: 0.19, green: 0.70, blue: 0.35)

    private func ring(_ color: Color, dash: [CGFloat] = []) -> some View {
        Circle().stroke(color, style: StrokeStyle(lineWidth: 1.7 * u, dash: dash)).frame(width: 11.2 * u)
    }

    private func line(_ points: [(CGFloat, CGFloat)]) -> some View {
        Path { $0.addLines(points.map { CGPoint(x: $0.0 * u, y: $0.1 * u) }) }
            .stroke(.white, lineWidth: 1.5 * u)
    }

    // MARK: In a menu

    private static var menuImages: [String: UIImage] = [:]

    /// A menu only draws images, so the mark as one, in the menu's colours.
    fileprivate static func menuImage(_ status: TaskStatus, in environment: EnvironmentValues) -> UIImage {
        let accent = Color.accentColor.resolve(in: environment)
        let key = "\(status.rawValue) \(environment.colorScheme) \(accent)"
        if let image = menuImages[key] { return image }
        let renderer = ImageRenderer(content: TaskStatusMark(status: status, turns: false)
            .environment(\.colorScheme, environment.colorScheme)
            .tint(Color(accent)))
        renderer.scale = environment.displayScale
        let image = (renderer.uiImage ?? UIImage()).withRenderingMode(.alwaysOriginal)
        menuImages[key] = image
        return image
    }
}

/// Three quarters of a ring, turning. Core Animation turns it, off the main
/// thread, so a long list of them costs no redraws and never stutters.
private struct TurningRing: UIViewRepresentable {
    let diameter: CGFloat
    let lineWidth: CGFloat

    func makeUIView(context: Context) -> RingView { RingView() }

    func updateUIView(_ view: RingView, context: Context) {
        view.ring.strokeColor = Color.accentColor.resolve(in: context.environment).cgColor
        view.ring.lineWidth = lineWidth
        view.diameter = diameter
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: RingView, context: Context) -> CGSize? {
        CGSize(width: diameter + lineWidth, height: diameter + lineWidth)
    }

    final class RingView: UIView {
        private static let turn: CFTimeInterval = 0.9
        override static var layerClass: AnyClass { CAShapeLayer.self }
        var ring: CAShapeLayer { layer as! CAShapeLayer }
        var diameter: CGFloat = 0 { didSet { if diameter != oldValue { setNeedsLayout() } } }

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
            ring.fillColor = nil
            ring.lineCap = .round
        }

        @available(*, unavailable) required init?(coder: NSCoder) { fatalError("init(coder:) isn't used") }

        override func layoutSubviews() {
            super.layoutSubviews()
            ring.path = UIBezierPath(arcCenter: CGPoint(x: bounds.midX, y: bounds.midY), radius: diameter / 2,
                                     startAngle: 0, endAngle: 1.5 * .pi, clockwise: true).cgPath
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard window != nil else { return layer.removeAnimation(forKey: "turn") }
            let spin = CABasicAnimation(keyPath: "transform.rotation.z")
            spin.fromValue = 0
            spin.toValue = 2 * Double.pi
            spin.duration = Self.turn
            spin.repeatCount = .infinity
            // Started on a whole turn of the clock, so every ring on the page turns together.
            let now = layer.convertTime(CACurrentMediaTime(), from: nil)
            spin.beginTime = (now / Self.turn).rounded(.down) * Self.turn
            // Else going to the Home Screen and back leaves it stopped.
            spin.isRemovedOnCompletion = false
            layer.add(spin, forKey: "turn")
        }
    }
}

/// Needs you, beside a task's status and never in place of it. Dark words on
/// amber in both looks, about 8:1.
struct NeedsYouBadge: View {
    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "hand.raised.fill")
            Text("Needs you")
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(Color(white: 0.12))
        .padding(.horizontal, 7)
        .padding(.vertical, 2)
        .background(Color(red: 1, green: 0.62, blue: 0.04), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
        .lineLimit(1)
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Needs you")
    }
}

/// A status in a menu: its mark and its name.
struct TaskStatusLabel: View {
    let status: TaskStatus
    @Environment(\.self) private var environment

    var body: some View {
        Label { Text(status.title) } icon: { Image(uiImage: TaskStatusMark.menuImage(status, in: environment)) }
    }
}

/// The statuses under their three groups, for a menu, the one the task has
/// ticked. Picking that one again counts: it says a task an agent finished isn't.
struct TaskStatusItems: View {
    let task: PhoneTask
    let actions: TaskActions

    var body: some View {
        ForEach(TaskStatusGroup.allCases, id: \.self) { group in
            Section(group.title) {
                ForEach(group.statuses, id: \.self) { status in
                    Toggle(isOn: Binding(get: { status.isCurrent(for: task) }, set: { _ in actions.pick(task, status) })) {
                        TaskStatusLabel(status: status)
                    }
                }
            }
        }
    }
}
