import SwiftUI
import ThreadbearKit

/// The titles and states of the PRs in the open thread, for their pills: asked
/// of its runner together, and kept a minute. A runner that can't say leaves a
/// pill with its link's words.
@Observable final class PRFacts {
    private(set) var known: [String: PRFact] = [:]
    @ObservationIgnored private var askedAt: [String: Date] = [:]
    @ObservationIgnored private var waiting: [String] = []
    @ObservationIgnored private let ask: @MainActor ([String]) async -> [PRFact]

    init(ask: @escaping @MainActor ([String]) async -> [PRFact]) { self.ask = ask }

    func want(_ urls: [String]) {
        let now = Date.now
        let stale = urls.filter { now.timeIntervalSince(askedAt[$0] ?? .distantPast) >= 60 }
        guard !stale.isEmpty else { return }
        if waiting.isEmpty { Task { await send() } }
        for url in stale where !waiting.contains(url) {
            askedAt[url] = now
            waiting.append(url)
        }
    }

    private func send() async {
        // The page's other lines appear in the same moment.
        try? await Task.sleep(for: .milliseconds(50))
        let urls = waiting
        waiting = []
        // phone:prStates takes 40 at once.
        for start in stride(from: 0, to: urls.count, by: 40) {
            for fact in await ask(Array(urls[start..<min(start + 40, urls.count)])) { known[fact.url] = fact }
        }
    }
}

extension EnvironmentValues {
    /// The open thread's. Nil outside one.
    @Entry var prFacts: PRFacts?
}

/// A line of a message, with each link that names a pull request as a pill:
/// a solid tab in its state's colour, its number, then its title, as the Mac
/// draws it. The tab tells it from a task with the same number (Mike, 22 Dec
/// 2026). It stays one Text, so it wraps, and a pill opens as its link would.
struct LinkedText: View {
    let pieces: [PRPiece]
    @Environment(\.prFacts) private var facts
    @Environment(\.scenePhase) private var scenePhase

    init(_ text: AttributedString) { pieces = PRPiece.pieces(text) }

    private var prs: [String] {
        pieces.compactMap { if case let .pill(pr, _, _) = $0 { pr.url } else { nil } }
    }

    var body: some View {
        let prs = prs
        if prs.isEmpty {
            words
        } else {
            words
                .textRenderer(PRPillRenderer())
                .onAppear { facts?.want(prs) }
                .onChange(of: prs) { facts?.want(prs) }
                .onChange(of: scenePhase) { if scenePhase == .active { facts?.want(prs) } }
        }
    }

    private var words: Text {
        pieces.enumerated().reduce(Text(verbatim: "")) { line, piece in
            switch piece.element {
            case let .words(text): Text("\(line)\(Text(text))")
            case let .pill(pr, link, written): Text("\(line)\(pill(piece.offset, pr, link, written))")
            }
        }
    }

    private func pill(_ id: Int, _ pr: PRRef, _ link: URL, _ written: String) -> Text {
        let fact = facts?.known[pr.url]
        let name = PRName(words: written, pr: pr, title: fact?.title)
        // Spaces and joins that don't break, so a pill stays on one line.
        let gap = "\u{202F}", join = "\u{2060}"
        let state = fact.map { "\($0.state.rawValue.capitalized) pull request" } ?? "Pull request"
        // Only room for the tab: the renderer draws it. It's in the link, so a tap on it opens too.
        var room = AttributedString("\u{2060}\u{2003}\u{2060}" + gap + join)
        room.link = link
        let tab = Text(room)
            .accessibilityLabel(Text(state))
            .font(.subheadline)
            .customAttribute(PRPillPart(id: id, state: fact?.state, isTab: true))
        var label = AttributedString(join + gap + gap + (name?.label ?? written))
        label.foregroundColor = .primary
        var title = AttributedString((name?.words).map { "\u{00A0}\u{202F}" + $0.replacing(" ", with: "\u{00A0}") } ?? "")
        title.foregroundColor = .secondary
        var both = label + title + AttributedString(gap + gap)
        both.link = link
        let body = Text(both)
            .font(.subheadline)
            .fontWeight(.regular)
            .customAttribute(PRPillPart(id: id, state: fact?.state, isTab: false))
        return Text("\(tab)\(body)")
    }
}

/// The pull request mark the Mac and the website draw (web/src/icons.tsx's
/// PullRequest): SF Symbols' own reads as a merge arrow this small.
enum PRMark {
    static func draw(in tab: CGRect, height: CGFloat, stroke: (Path, StrokeStyle) -> Void) {
        // Drawn on a 16-point square, with 2 points clear all round.
        let scale = height / 12
        var mark = Path()
        mark.addEllipse(in: CGRect(x: 10, y: 10, width: 4, height: 4))
        mark.addEllipse(in: CGRect(x: 2, y: 2, width: 4, height: 4))
        mark.move(to: CGPoint(x: 8.7, y: 4))
        mark.addLine(to: CGPoint(x: 10.7, y: 4))
        mark.addQuadCurve(to: CGPoint(x: 12, y: 5.3), control: CGPoint(x: 12, y: 4))
        mark.addLine(to: CGPoint(x: 12, y: 10))
        mark.move(to: CGPoint(x: 4, y: 6))
        mark.addLine(to: CGPoint(x: 4, y: 14))
        let place = CGAffineTransform(translationX: tab.midX - 8 * scale, y: tab.midY - 8 * scale).scaledBy(x: scale, y: scale)
        stroke(mark.applying(place), StrokeStyle(lineWidth: 1.5 * scale, lineCap: .round, lineJoin: .round))
    }
}

/// Which pill a run of a line's text is in, and whether it's the tab.
private struct PRPillPart: TextAttribute {
    var id: Int
    var state: PRFact.State?
    var isTab: Bool
}

/// Draws each pill's fill behind its words.
private struct PRPillRenderer: TextRenderer {
    var displayPadding: EdgeInsets { EdgeInsets(top: 3, leading: 1, bottom: 3, trailing: 1) }

    func draw(layout: Text.Layout, in context: inout GraphicsContext) {
        for line in layout {
            var pills: [Int: (state: PRFact.State?, all: CGRect, tab: CGRect)] = [:]
            for run in line {
                guard let part = run[PRPillPart.self] else { continue }
                let rect = run.typographicBounds.rect
                let was = pills[part.id] ?? (part.state, .null, .null)
                pills[part.id] = (part.state, was.all.union(rect), part.isTab ? was.tab.union(rect) : was.tab)
            }
            for pill in pills.values {
                let box = pill.all.insetBy(dx: 0, dy: -1.5)
                let shape = Path(roundedRect: box, cornerRadius: 5, style: .continuous)
                context.fill(shape, with: .color(Look.chip))
                guard !pill.tab.isNull else { continue }
                var tab = context
                tab.clip(to: shape)
                let fill = CGRect(x: box.minX, y: box.minY, width: pill.tab.maxX - box.minX, height: box.height)
                tab.fill(Path(fill), with: .color(Look.pullRequest(pill.state)))
                PRMark.draw(in: fill, height: box.height * 0.54) { tab.stroke($0, with: .color(.white), style: $1) }
            }
            for run in line { context.draw(run) }
        }
    }
}
