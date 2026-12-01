import Foundation

/// Watches the live `phone:runners` stream and app lifecycle so a silently
/// frozen Convex WebSocket recovers by itself instead of leaving the inbox
/// stuck on "M5 offline since …".
///
/// The Rust `MobileConvexClient` can stop delivering live updates without
/// flipping `connected` to `false` (after background suspension, a brief app
/// switch, or a Wi-Fi/cellular handoff). Because every online runner sends a
/// heartbeat every 60 s, silence past `onlineStallAfter` triggers a one-shot
/// `phone:runners` probe (with `probeTimeout`). If the probe times out, fails,
/// or returns newer runner timestamps than the live stream has delivered, the
/// app rebuilds the Convex client. If the probe answers promptly with the same
/// stale timestamps, the Macs really are asleep and no reconnect churn happens.
public struct ConnectionWatchdog: Sendable {
    /// Action the app should take after a lifecycle, network, tick or probe event.
    public enum Action: Equatable, Sendable {
        case none
        case probe
        case reconnect
    }

    /// Outcome of a one-shot `phone:runners` liveness probe.
    public enum ProbeResult: Sendable {
        case answered([PhoneRunner])
        case failed
        case unauthorized
    }

    /// Background stays longer than this rebuild the client immediately on return.
    public static let backgroundReconnectAfter: TimeInterval = 5
    /// How long a one-shot probe waits before declaring the socket stalled.
    public static let probeTimeout: TimeInterval = 10
    /// Silence past this while a runner was online triggers a probe (before the 180 s offline banner).
    public static let onlineStallAfter: TimeInterval = 150
    /// Minimum time after a live delivery before probing based on `lastSeenAt` age (one tick).
    public static let minDeliveryAgeBeforeProbe: TimeInterval = 15
    /// Foreground probe cadence when all runners genuinely appear offline.
    public static let offlineProbeInterval: TimeInterval = 300
    /// If a newly opened connection claims to be connected yet delivers nothing, probe after this.
    public static let initialDeliveryTimeout: TimeInterval = 30
    /// Minimum gap between automatic reconnects from probe failures.
    public static let minReconnectGap: TimeInterval = 10
    /// Minimum gap between reconnects triggered by OS network path changes.
    public static let networkReconnectCooldown: TimeInterval = 2

    public private(set) var isForeground: Bool
    public private(set) var isProbing = false
    public private(set) var stoppedForAuth = false
    public private(set) var consecutiveAutoReconnects = 0

    private var connectionStartedAt: Date?
    private var lastDeliveryAt: Date?
    private var lastProbeAt: Date?
    private var lastReconnectAt: Date?
    private var backgroundedAt: Date?
    private var sawOnlineOnConnection = false
    private var pendingNetworkReconnect = false
    private var deliveryDuringProbe = false

    public init(isForeground: Bool = true) {
        self.isForeground = isForeground
    }

    /// Records that a new Convex client has been started.
    /// Set `automatic: true` when triggered by the watchdog (probe failure or stale stream)
    /// so repeated failures back off instead of thrashing.
    public mutating func connectionStarted(at now: Date, automatic: Bool = false) {
        connectionStartedAt = now
        lastDeliveryAt = nil
        lastProbeAt = nil
        isProbing = false
        lastReconnectAt = now
        sawOnlineOnConnection = false
        pendingNetworkReconnect = false
        deliveryDuringProbe = false
        if automatic {
            consecutiveAutoReconnects = min(consecutiveAutoReconnects + 1, 6)
        } else {
            consecutiveAutoReconnects = 0
            stoppedForAuth = false
        }
    }

    /// Stops all automatic probes and reconnects after a refused/expired token
    /// until the app starts a non-automatic connection (such as re-pairing).
    public mutating func authRejected() {
        stoppedForAuth = true
        isProbing = false
        pendingNetworkReconnect = false
    }

    /// Clears connection state (for example on unpairing).
    public mutating func reset() {
        connectionStartedAt = nil
        lastDeliveryAt = nil
        lastProbeAt = nil
        lastReconnectAt = nil
        backgroundedAt = nil
        isProbing = false
        stoppedForAuth = false
        sawOnlineOnConnection = false
        pendingNetworkReconnect = false
        deliveryDuringProbe = false
        consecutiveAutoReconnects = 0
    }

    public mutating func wentToBackground(at now: Date) {
        isForeground = false
        backgroundedAt = now
        isProbing = false
        deliveryDuringProbe = false
    }

    public mutating func cameToForeground(runners: [PhoneRunner], connected: Bool, at now: Date) -> Action {
        isForeground = true
        let since = backgroundedAt
        backgroundedAt = nil
        let hadNetworkChange = pendingNetworkReconnect
        pendingNetworkReconnect = false

        guard connectionStartedAt != nil, !stoppedForAuth else { return .none }

        if let since {
            let away = now.timeIntervalSince(since)
            if away < 0 || away > Self.backgroundReconnectAfter {
                return .reconnect
            }
        }
        if hadNetworkChange {
            return .reconnect
        }
        return tick(runners: runners, connected: connected, at: now)
    }

    /// Called when the OS reports a network interface switch or regaining connectivity.
    public mutating func networkChanged(at now: Date) -> Action {
        guard connectionStartedAt != nil, !stoppedForAuth else { return .none }
        if !isForeground {
            pendingNetworkReconnect = true
            return .none
        }
        // A fresh network path gets a clean retry slate.
        consecutiveAutoReconnects = 0
        if let last = lastReconnectAt {
            let elapsed = now.timeIntervalSince(last)
            if elapsed >= 0 && elapsed < Self.networkReconnectCooldown {
                // Remember the network change so the next tick reconnects once cooldown
                // expires if no live delivery arrived in the meantime.
                pendingNetworkReconnect = true
                return .none
            }
        }
        pendingNetworkReconnect = false
        return .reconnect
    }

    /// Called only when the live `phone:runners` subscription actually emits a value.
    public mutating func runnersDelivered(_ runners: [PhoneRunner], at now: Date) {
        lastDeliveryAt = now
        // Live deliveries resumed: drop any earlier probe cooldown so a later stall
        // is still caught at onlineStallAfter (150 s), before the 180 s offline banner.
        lastProbeAt = nil
        pendingNetworkReconnect = false
        if isProbing { deliveryDuringProbe = true }
        consecutiveAutoReconnects = 0
        if runners.contains(where: { $0.isOnline(at: now) }) {
            sawOnlineOnConnection = true
        }
    }

    /// Periodic foreground check (called on the app's 15 s clock tick).
    public mutating func tick(runners: [PhoneRunner], connected: Bool, at now: Date) -> Action {
        guard isForeground, !isProbing, !stoppedForAuth, let startedAt = connectionStartedAt else { return .none }

        if pendingNetworkReconnect {
            let cooledDown: Bool
            if let last = lastReconnectAt {
                let elapsed = now.timeIntervalSince(last)
                cooledDown = elapsed < 0 || elapsed >= Self.networkReconnectCooldown
            } else {
                cooledDown = true
            }
            if cooledDown {
                pendingNetworkReconnect = false
                return .reconnect
            }
            return .none
        }

        if let lastProbeAt {
            let sinceProbe = now.timeIntervalSince(lastProbeAt)
            if sinceProbe < 0 {
                self.lastProbeAt = now
                return .none
            }
            if sinceProbe < Self.offlineProbeInterval {
                return .none
            }
        }

        // Case 1: Nothing has arrived on this connection yet.
        guard let deliveredAt = lastDeliveryAt else {
            let sinceStart = now.timeIntervalSince(startedAt)
            if sinceStart < 0 {
                connectionStartedAt = now
                return .none
            }
            let threshold = connected ? initialDeliveryThreshold() : Self.offlineProbeInterval
            guard sinceStart >= threshold else { return .none }
            isProbing = true
            deliveryDuringProbe = false
            return .probe
        }

        let sinceDelivery = now.timeIntervalSince(deliveredAt)
        if sinceDelivery < 0 {
            lastDeliveryAt = now
            return .none
        }

        let anyOnline = runners.contains { $0.isOnline(at: now) }
        if anyOnline || sawOnlineOnConnection {
            let newestAge = runners.map(\.lastSeenAt).max().map { now.timeIntervalSince($0) }
            let agedPastOnlineStall = sinceDelivery >= Self.minDeliveryAgeBeforeProbe
                && (newestAge.map { $0 >= Self.onlineStallAfter } ?? false)
            guard sinceDelivery >= Self.onlineStallAfter || agedPastOnlineStall else { return .none }
        } else {
            guard sinceDelivery >= Self.offlineProbeInterval else { return .none }
        }
        isProbing = true
        deliveryDuringProbe = false
        return .probe
    }

    /// Handles the result of a one-shot `phone:runners` probe.
    /// Pass `currentRunners` from BEFORE applying any probe snapshot to UI state.
    public mutating func probeFinished(_ result: ProbeResult, currentRunners: [PhoneRunner], at now: Date) -> Action {
        let sawLiveDelivery = deliveryDuringProbe
        isProbing = false
        deliveryDuringProbe = false
        if case .unauthorized = result {
            authRejected()
            return .none
        }
        // A live delivery arrived while the probe was in flight, proving the
        // WebSocket is alive: ignore the slower or failed probe result so we
        // don't tear down a healthy socket, overwrite sawOnlineOnConnection,
        // or reinstate the 5-minute probe cooldown.
        if sawLiveDelivery {
            return .none
        }
        lastProbeAt = now
        switch result {
        case .unauthorized:
            authRejected()
            return .none
        case .failed:
            guard !stoppedForAuth else { return .none }
            return canAutoReconnect(at: now) ? .reconnect : .none
        case let .answered(fresh):
            guard !stoppedForAuth else { return .none }
            let missedLiveDelivery = lastDeliveryAt == nil || Self.hasNewerRunners(fresh, than: currentRunners)
            if missedLiveDelivery {
                return canAutoReconnect(at: now) ? .reconnect : .none
            }
            // Live subscription matches the server: Macs really are offline.
            sawOnlineOnConnection = fresh.contains { $0.isOnline(at: now) }
            return .none
        }
    }

    /// True if `fresh` contains a newer heartbeat or a different runner set than `current`.
    public static func hasNewerRunners(_ fresh: [PhoneRunner], than current: [PhoneRunner]) -> Bool {
        if current.isEmpty { return !fresh.isEmpty }
        let currentById = Dictionary(current.map { ($0.runnerId, $0) }, uniquingKeysWith: { first, _ in first })
        if fresh.count != currentById.count { return true }
        for runner in fresh {
            guard let old = currentById[runner.runnerId] else { return true }
            if runner.lastSeenAt > old.lastSeenAt { return true }
        }
        return false
    }

    private func initialDeliveryThreshold() -> TimeInterval {
        let multiplier = Double(1 << min(consecutiveAutoReconnects, 4))
        return min(Self.initialDeliveryTimeout * multiplier, Self.offlineProbeInterval)
    }

    private func canAutoReconnect(at now: Date) -> Bool {
        guard let last = lastReconnectAt else { return true }
        let elapsed = now.timeIntervalSince(last)
        return elapsed < 0 || elapsed >= Self.minReconnectGap
    }
}
