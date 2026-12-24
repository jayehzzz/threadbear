#if DEBUG
import UIKit

/// Screenshots only (`-ThreadbearDoneMenu`, `-ThreadbearTaskStatusMenu`): opens a
/// done card row's menu button, or an open task's status chip, as a tap would, since a SwiftUI Menu can't be opened from code.
/// Debug builds only: it calls UIKit's own private present.
@MainActor
enum MenuOpener {
    static func open(row: Int = 0) {
        let found = windows.flatMap(listMenus)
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
        present(rows[row])
    }

    /// The first menu on the sheet that's up: an open task's status chip.
    static func openFirstOnSheet() {
        guard let sheet = windows.compactMap({ $0.rootViewController?.presentedViewController?.view }).first else { return }
        let top = { (menu: Menu) in menu.view.convert(menu.view.bounds, to: nil).origin }
        // The list and the comment box have ones of their own, both far bigger than a chip.
        let chips = listMenus(in: sheet).filter { $0.view.bounds.width < 220 && $0.view.bounds.height < 60 }
        NSLog("MenuOpener: %d chips on the sheet", chips.count)
        guard let first = chips.min(by: { (top($0).y, top($0).x) < (top($1).y, top($1).x) }) else { return }
        present(first)
    }

    private typealias Menu = (view: UIView, interaction: UIContextMenuInteraction)

    private static var windows: [UIWindow] {
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
    }

    private static func listMenus(in view: UIView) -> [Menu] {
        let own = view.isHidden || view.window == nil ? [] : view.interactions.compactMap { $0 as? UIContextMenuInteraction }
        return own.map { (view, $0) } + view.subviews.flatMap(listMenus)
    }

    private static func present(_ menu: Menu) {
        let (view, interaction) = menu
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
