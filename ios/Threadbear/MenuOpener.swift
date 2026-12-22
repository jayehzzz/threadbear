#if DEBUG
import UIKit

/// Screenshots only (`-ThreadbearDoneMenu`): opens a done card row's menu button
/// on screen as a tap would, since a SwiftUI Menu can't be opened from code.
/// Debug builds only: it calls UIKit's own private present.
@MainActor
enum MenuOpener {
    static func open(row: Int = 0) {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        var found: [(UIView, UIContextMenuInteraction)] = []
        func walk(_ view: UIView) {
            for case let interaction as UIContextMenuInteraction in view.interactions where !view.isHidden && view.window != nil {
                found.append((view, interaction))
            }
            view.subviews.forEach(walk)
        }
        windows.forEach(walk)
        // The done card's rows are small menu buttons at the right, below
        // the navigation bar, top to bottom.
        let rows = found.filter { view, _ in
            let frame = view.convert(view.bounds, to: nil)
            let window = view.window?.bounds ?? .zero
            // Below the navigation bar, whose ⋯ is a menu button at the right too.
            return frame.width < 60 && frame.minX > window.width * 0.7 && frame.minY > window.height * 0.2
        }
        .sorted { $0.0.convert($0.0.bounds, to: nil).minY < $1.0.convert($1.0.bounds, to: nil).minY }
        NSLog("MenuOpener: %d menu buttons, %d at the right", found.count, rows.count)
        guard rows.indices.contains(row) else { return }
        let (view, interaction) = rows[row]
        let selector = NSSelectorFromString("_presentMenuAtLocation:")
        guard interaction.responds(to: selector) else {
            NSLog("MenuOpener: no present on this iOS")
            return
        }
        typealias Present = @convention(c) (AnyObject, Selector, CGPoint) -> Void
        let present = unsafeBitCast(interaction.method(for: selector), to: Present.self)
        present(interaction, selector, CGPoint(x: view.bounds.midX, y: view.bounds.midY))
    }
}
#endif
