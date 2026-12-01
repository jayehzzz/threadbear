import Foundation
import Network

/// Watches the device's active network path and notifies the app when
/// connectivity returns or switches interfaces (for example Wi-Fi to cellular),
/// since `convex-swift`'s Rust WebSocket can stay silently wedged across handoffs.
nonisolated final class NetworkWatcher: @unchecked Sendable {
    private let monitor = NWPathMonitor()
    private let queue = DispatchQueue(label: "com.mikerosoft.threadbear.network-watcher")
    private var initialized = false
    private var lastInterfaces: Set<NWInterface.InterfaceType>?

    init(onChange: @escaping @MainActor @Sendable () -> Void) {
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            let current: Set<NWInterface.InterfaceType>? = path.status == .satisfied
                ? Self.activeInterfaces(path)
                : nil

            if !initialized {
                initialized = true
                lastInterfaces = current
                return
            }

            let previous = lastInterfaces
            lastInterfaces = current

            // Only rebuild when a usable network appears or the active interface set changes.
            guard let current, current != previous else { return }
            Task { @MainActor in onChange() }
        }
        monitor.start(queue: queue)
    }

    deinit {
        monitor.cancel()
    }

    private static func activeInterfaces(_ path: NWPath) -> Set<NWInterface.InterfaceType> {
        let kinds: [NWInterface.InterfaceType] = [.wifi, .cellular, .wiredEthernet, .other]
        return Set(kinds.filter { path.usesInterfaceType($0) })
    }
}
