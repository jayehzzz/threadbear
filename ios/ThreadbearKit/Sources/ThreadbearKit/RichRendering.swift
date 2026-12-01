import Foundation

/// A page is drawn once into a bounded image, then its browser is discarded.
/// UUID ownership makes late completion/cancellation release only its own slot.
public struct RichRenderBudget: Sendable {
    public static let limit = 2
    private var active: Set<UUID> = []
    public init() {}
    public var count: Int { active.count }
    public mutating func claim(_ id: UUID) -> Bool {
        guard active.count < Self.limit, !active.contains(id) else { return false }
        active.insert(id)
        return true
    }
    public mutating func release(_ id: UUID) { active.remove(id) }
}

/// Bounded waiting and failure memory shared by all visible reply previews.
@MainActor public final class RichRenderQueue {
    private var slots = RichRenderBudget()
    private var waiting: [(UUID, @MainActor () -> Void)] = []
    private var failures: [String] = []
    public init() {}
    public var activeCount: Int { slots.count }
    public var waitingCount: Int { waiting.count }
    public func request(_ id: UUID, key: String, begin: @escaping @MainActor () -> Void) -> Bool {
        guard !failures.contains(key) else { return false }
        if slots.claim(id) { begin(); return true }
        guard waiting.count < 8, !waiting.contains(where: { $0.0 == id }) else { return false }
        waiting.append((id, begin))
        return true
    }
    public func release(_ id: UUID) {
        waiting.removeAll { $0.0 == id }
        slots.release(id)
        while let first = waiting.first, slots.claim(first.0) {
            waiting.removeFirst()
            first.1()
        }
    }
    public func failed(_ key: String) {
        failures.removeAll { $0 == key }
        failures.append(key)
        if failures.count > 64 { failures.removeFirst() }
    }
}
