import Foundation
import Testing
@testable import ThreadbearKit

@Suite struct ConnectionWatchdogTests {
    let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    private func runner(_ id: String, seenAt: Date) -> PhoneRunner {
        PhoneRunner(runnerId: id, name: id, lastSeenAt: seenAt)
    }

    @Test func backgroundLongerThanFiveSecondsReconnectsOnReturn() {
        var w = ConnectionWatchdog(isForeground: true)
        w.connectionStarted(at: t0)
        let list = [runner("m5", seenAt: t0)]
        w.runnersDelivered(list, at: t0)

        // Short background (<= 5 s): no forced reconnect while runners are fresh.
        w.wentToBackground(at: t0.addingTimeInterval(10))
        #expect(w.cameToForeground(runners: list, connected: true, at: t0.addingTimeInterval(15)) == .none)

        // Longer background (> 5 s): rebuilds the client.
        w.wentToBackground(at: t0.addingTimeInterval(20))
        #expect(w.cameToForeground(runners: list, connected: true, at: t0.addingTimeInterval(26)) == .reconnect)
    }

    @Test func silentStreamWhileRunnerWasOnlineProbesBeforeOfflineBanner() {
        var w = ConnectionWatchdog(isForeground: true)
        w.connectionStarted(at: t0)
        let list = [runner("m5", seenAt: t0)]
        w.runnersDelivered(list, at: t0)

        // Still fresh before 150 s.
        #expect(w.tick(runners: list, connected: true, at: t0.addingTimeInterval(149)) == .none)
        // At 150 s (before the 180 s offline threshold): probes once.
        #expect(w.tick(runners: list, connected: true, at: t0.addingTimeInterval(150)) == .probe)
        // Does not stack a second probe while one is in flight.
        #expect(w.tick(runners: list, connected: true, at: t0.addingTimeInterval(155)) == .none)

        // Probe times out / fails -> reconnects.
        #expect(w.probeFinished(.failed, currentRunners: list, at: t0.addingTimeInterval(160)) == .reconnect)
    }

    @Test func probeReturningNewerHeartbeatTriggersReconnect() {
        var w = ConnectionWatchdog(isForeground: true)
        w.connectionStarted(at: t0)
        let stale = [runner("m5", seenAt: t0)]
        w.runnersDelivered(stale, at: t0)

        #expect(w.tick(runners: stale, connected: true, at: t0.addingTimeInterval(150)) == .probe)
        let newer = [runner("m5", seenAt: t0.addingTimeInterval(120))]
        #expect(w.probeFinished(.answered(newer), currentRunners: stale, at: t0.addingTimeInterval(151)) == .reconnect)
    }

    @Test func probeConfirmingMacsAreReallyAsleepDoesNotReconnectAndBacksOffToFiveMinutes() {
        var w = ConnectionWatchdog(isForeground: true)
        w.connectionStarted(at: t0)
        let asleep = [runner("m5", seenAt: t0.addingTimeInterval(-600))]
        w.runnersDelivered(asleep, at: t0)

        // Already offline on connect: waits 300 s, not 150 s.
        #expect(w.tick(runners: asleep, connected: true, at: t0.addingTimeInterval(200)) == .none)
        #expect(w.tick(runners: asleep, connected: true, at: t0.addingTimeInterval(300)) == .probe)

        // Server agrees M5 is still asleep -> no reconnect.
        #expect(w.probeFinished(.answered(asleep), currentRunners: asleep, at: t0.addingTimeInterval(301)) == .none)
        // Next probe waits another 300 s after probeFinished (301 + 300 = 601).
        #expect(w.tick(runners: asleep, connected: true, at: t0.addingTimeInterval(600)) == .none)
        #expect(w.tick(runners: asleep, connected: true, at: t0.addingTimeInterval(601)) == .probe)
    }

    @Test func networkChangeReconnectsImmediatelyInForegroundOrDefersUntilReturn() {
        var w = ConnectionWatchdog(isForeground: true)
        w.connectionStarted(at: t0)
        let list = [runner("m5", seenAt: t0)]
        w.runnersDelivered(list, at: t0)

        // Cooldown prevents flapping right after connectionStarted.
        #expect(w.networkChanged(at: t0.addingTimeInterval(1)) == .none)
        #expect(w.networkChanged(at: t0.addingTimeInterval(3)) == .reconnect)
        w.connectionStarted(at: t0.addingTimeInterval(3))

        // Cooldown defers a network change during the first 2 s instead of dropping it,
        // so the next tick after cooldown still reconnects if no live delivery arrived.
        var offlineStart = ConnectionWatchdog(isForeground: true)
        offlineStart.connectionStarted(at: t0)
        #expect(offlineStart.networkChanged(at: t0.addingTimeInterval(1)) == .none)
        #expect(offlineStart.tick(runners: [], connected: false, at: t0.addingTimeInterval(1)) == .none)
        #expect(offlineStart.tick(runners: [], connected: false, at: t0.addingTimeInterval(15)) == .reconnect)

        // If a live delivery arrives during the cooldown, the deferred reconnect is cleared.
        var recovered = ConnectionWatchdog(isForeground: true)
        recovered.connectionStarted(at: t0)
        #expect(recovered.networkChanged(at: t0.addingTimeInterval(1)) == .none)
        recovered.runnersDelivered(list, at: t0.addingTimeInterval(2))
        #expect(recovered.tick(runners: list, connected: true, at: t0.addingTimeInterval(15)) == .none)

        // Network switch during a short (< 5 s) background still reconnects on return.
        w.wentToBackground(at: t0.addingTimeInterval(10))
        #expect(w.networkChanged(at: t0.addingTimeInterval(11)) == .none)
        #expect(w.cameToForeground(runners: list, connected: true, at: t0.addingTimeInterval(13)) == .reconnect)
    }

    @Test func connectedClientWithNoInitialDeliveryProbesAndBacksOff() {
        var w = ConnectionWatchdog(isForeground: true)
        w.connectionStarted(at: t0)

        // Disconnected client doesn't probe at 30 s (lets transport reconnect on its own).
        #expect(w.tick(runners: [], connected: false, at: t0.addingTimeInterval(35)) == .none)
        // Connected client that still delivered nothing at 30 s probes.
        #expect(w.tick(runners: [], connected: true, at: t0.addingTimeInterval(30)) == .probe)
        #expect(w.probeFinished(.failed, currentRunners: [], at: t0.addingTimeInterval(40)) == .reconnect)

        // Automatic reconnect backs off: 60 s before next initial-delivery probe.
        w.connectionStarted(at: t0.addingTimeInterval(40), automatic: true)
        #expect(w.consecutiveAutoReconnects == 1)
        #expect(w.tick(runners: [], connected: true, at: t0.addingTimeInterval(75)) == .none)
        #expect(w.tick(runners: [], connected: true, at: t0.addingTimeInterval(100)) == .probe)

        // A live delivery resets the backoff.
        w.runnersDelivered([runner("m5", seenAt: t0.addingTimeInterval(100))], at: t0.addingTimeInterval(101))
        #expect(w.consecutiveAutoReconnects == 0)
    }

    @Test func unauthorizedProbeStopsAllFutureProbesAndReconnects() {
        var w = ConnectionWatchdog(isForeground: true)
        w.connectionStarted(at: t0)
        let list = [runner("m5", seenAt: t0)]
        w.runnersDelivered(list, at: t0)

        #expect(w.tick(runners: list, connected: true, at: t0.addingTimeInterval(150)) == .probe)
        #expect(w.probeFinished(.unauthorized, currentRunners: list, at: t0.addingTimeInterval(151)) == .none)
        #expect(!w.isProbing)
        #expect(w.stoppedForAuth)

        // Future ticks, network changes and resume returns stay stopped until a fresh pairing.
        #expect(w.tick(runners: list, connected: true, at: t0.addingTimeInterval(600)) == .none)
        #expect(w.networkChanged(at: t0.addingTimeInterval(605)) == .none)
        w.wentToBackground(at: t0.addingTimeInterval(610))
        #expect(w.cameToForeground(runners: list, connected: true, at: t0.addingTimeInterval(630)) == .none)

        // Re-pairing clears the auth stop.
        w.connectionStarted(at: t0.addingTimeInterval(640), automatic: false)
        #expect(!w.stoppedForAuth)
    }

    @Test func emptyRunnerListStillProbesPeriodicallyForNewlyRegisteredRunners() {
        var w = ConnectionWatchdog(isForeground: true)
        w.connectionStarted(at: t0)
        w.runnersDelivered([], at: t0)
        #expect(w.tick(runners: [], connected: true, at: t0.addingTimeInterval(299)) == .none)
        #expect(w.tick(runners: [], connected: true, at: t0.addingTimeInterval(300)) == .probe)
        let appeared = [runner("m5", seenAt: t0.addingTimeInterval(290))]
        #expect(w.probeFinished(.answered(appeared), currentRunners: [], at: t0.addingTimeInterval(301)) == .reconnect)
    }

    @Test func liveDeliveryResetsProbeCooldownForSubsequentStall() {
        var w = ConnectionWatchdog(isForeground: true)
        w.connectionStarted(at: t0)
        let first = [runner("m5", seenAt: t0)]
        w.runnersDelivered(first, at: t0)

        // Probe at t=150 confirms no newer heartbeat yet.
        #expect(w.tick(runners: first, connected: true, at: t0.addingTimeInterval(150)) == .probe)
        #expect(w.probeFinished(.answered(first), currentRunners: first, at: t0.addingTimeInterval(151)) == .none)

        // Live heartbeats resume at t=160 and t=220, then the stream freezes.
        let second = [runner("m5", seenAt: t0.addingTimeInterval(160))]
        w.runnersDelivered(second, at: t0.addingTimeInterval(160))
        let third = [runner("m5", seenAt: t0.addingTimeInterval(220))]
        w.runnersDelivered(third, at: t0.addingTimeInterval(220))

        // Next stall is caught at 220 + 150 = 370 (before the 180 s offline banner at 400).
        #expect(w.tick(runners: third, connected: true, at: t0.addingTimeInterval(369)) == .none)
        #expect(w.tick(runners: third, connected: true, at: t0.addingTimeInterval(370)) == .probe)
    }

    @Test func probeAnsweredBeforeAnyLiveDeliveryTriggersReconnect() {
        var w = ConnectionWatchdog(isForeground: true)
        w.connectionStarted(at: t0)
        let cached = [runner("m5", seenAt: t0.addingTimeInterval(-600))]

        // After a freshConnection, cached runners are still on screen, but live stream never delivered.
        #expect(w.tick(runners: cached, connected: true, at: t0.addingTimeInterval(30)) == .probe)
        #expect(w.probeFinished(.answered(cached), currentRunners: cached, at: t0.addingTimeInterval(31)) == .reconnect)
    }

    @Test func cancelledProbeOnBackgroundDoesNotStartFiveMinuteCooldown() {
        var w = ConnectionWatchdog(isForeground: true)
        w.connectionStarted(at: t0)
        let list = [runner("m5", seenAt: t0)]
        w.runnersDelivered(list, at: t0)

        // Probe starts at t=150, then user backgrounds briefly at t=151 and returns at t=154.
        #expect(w.tick(runners: list, connected: true, at: t0.addingTimeInterval(150)) == .probe)
        w.wentToBackground(at: t0.addingTimeInterval(151))
        // Short background (3 s <= 5 s) must immediately re-probe rather than waiting 5 min.
        #expect(w.cameToForeground(runners: list, connected: true, at: t0.addingTimeInterval(154)) == .probe)
    }

    @Test func initialDeliveryWithAgedHeartbeatStillProbesBeforeOfflineBanner() {
        var w = ConnectionWatchdog(isForeground: true)
        w.connectionStarted(at: t0)
        // Initial delivery arrives with a heartbeat already 60 s old; offline banner hits at t=120.
        let aged = [runner("m5", seenAt: t0.addingTimeInterval(-60))]
        w.runnersDelivered(aged, at: t0)

        // Before 150 s heartbeat age (t=89 -> age 149 s): no probe yet.
        #expect(w.tick(runners: aged, connected: true, at: t0.addingTimeInterval(89)) == .none)
        // At t=90 (age 150 s, delivery age 90 s >= 15 s): probes 30 s BEFORE the 180 s banner!
        #expect(w.tick(runners: aged, connected: true, at: t0.addingTimeInterval(90)) == .probe)

        // Also works when the initial heartbeat is already 150 s old (banner hits 30 s later).
        var w2 = ConnectionWatchdog(isForeground: true)
        w2.connectionStarted(at: t0)
        let veryAged = [runner("m5", seenAt: t0.addingTimeInterval(-150))]
        w2.runnersDelivered(veryAged, at: t0)
        #expect(w2.tick(runners: veryAged, connected: true, at: t0.addingTimeInterval(14)) == .none)
        #expect(w2.tick(runners: veryAged, connected: true, at: t0.addingTimeInterval(15)) == .probe)
    }

    @Test func liveDeliveryDuringProbeSupersedesStaleOrFailedProbe() {
        var w = ConnectionWatchdog(isForeground: true)
        w.connectionStarted(at: t0)
        w.runnersDelivered([], at: t0)

        // At t=300, probe starts reading [] from Convex; before it returns, a live
        // delivery arrives with a newly registered runner [m5].
        #expect(w.tick(runners: [], connected: true, at: t0.addingTimeInterval(300)) == .probe)
        let appeared = [runner("m5", seenAt: t0.addingTimeInterval(301))]
        w.runnersDelivered(appeared, at: t0.addingTimeInterval(301))

        // Slower probe finishes with the older empty list: must NOT reconnect, must
        // NOT wipe sawOnlineOnConnection, and must NOT set a 5-min cooldown.
        #expect(w.probeFinished(.answered([]), currentRunners: appeared, at: t0.addingTimeInterval(302)) == .none)

        // If live delivery freezes after t=301, next stall is caught at 301 + 150 = 451 (not 302 + 300).
        #expect(w.tick(runners: appeared, connected: true, at: t0.addingTimeInterval(450)) == .none)
        #expect(w.tick(runners: appeared, connected: true, at: t0.addingTimeInterval(451)) == .probe)

        // Likewise, if a live heartbeat arrives while a probe is in flight and the HTTP probe fails/times out,
        // the healthy WebSocket is NOT torn down.
        let fresh = [runner("m5", seenAt: t0.addingTimeInterval(452))]
        w.runnersDelivered(fresh, at: t0.addingTimeInterval(452))
        #expect(w.probeFinished(.failed, currentRunners: fresh, at: t0.addingTimeInterval(461)) == .none)

        // Unauthorized still stops the watchdog even if a live delivery arrived during the probe.
        #expect(w.tick(runners: fresh, connected: true, at: t0.addingTimeInterval(602)) == .probe)
        let fresh2 = [runner("m5", seenAt: t0.addingTimeInterval(603))]
        w.runnersDelivered(fresh2, at: t0.addingTimeInterval(603))
        #expect(w.probeFinished(.unauthorized, currentRunners: fresh2, at: t0.addingTimeInterval(604)) == .none)
        #expect(w.stoppedForAuth)
    }

    @Test func liveDeliveryDuringProbeDoesNotReinstateFiveMinuteCooldown() {
        var w = ConnectionWatchdog(isForeground: true)
        w.connectionStarted(at: t0)
        let first = [runner("m5", seenAt: t0)]
        w.runnersDelivered(first, at: t0)

        // Probe starts at t=150; live heartbeat arrives at t=151 while probe is in flight.
        #expect(w.tick(runners: first, connected: true, at: t0.addingTimeInterval(150)) == .probe)
        let fresh = [runner("m5", seenAt: t0.addingTimeInterval(151))]
        w.runnersDelivered(fresh, at: t0.addingTimeInterval(151))
        // Probe returns the same heartbeat at t=152 -> no reconnect and no 5-min cooldown.
        #expect(w.probeFinished(.answered(fresh), currentRunners: fresh, at: t0.addingTimeInterval(152)) == .none)

        // If live delivery freezes after t=151, next stall is caught at 151 + 150 = 301 (before banner at 331).
        #expect(w.tick(runners: fresh, connected: true, at: t0.addingTimeInterval(300)) == .none)
        #expect(w.tick(runners: fresh, connected: true, at: t0.addingTimeInterval(301)) == .probe)
    }

    @Test func unwrapHTTPQueryHandlesSuccessAuth560AndServerErrors() throws {
        let ok = Data(#"{"status":"success","value":[{"runnerId":"m5","name":"M5","lastSeenAt":"2026-11-29T10:02:06.000Z"}]}"#.utf8)
        let unwrapped = try ConvexBackend.unwrapHTTPQuery(ok, statusCode: 200)
        let decoded = try JSONDecoder().decode([PhoneRunner].self, from: unwrapped)
        #expect(decoded.count == 1 && decoded[0].runnerId == "m5")

        let authErr = Data(#"{"status":"error","errorMessage":"Server Error","errorData":{"kind":"auth","message":"bad or expired phone token"}}"#.utf8)
        #expect(throws: TransportError.unauthorized("bad or expired phone token")) {
            _ = try ConvexBackend.unwrapHTTPQuery(authErr, statusCode: 200)
        }
        // Convex function errors can also come back with HTTP 560.
        #expect(throws: TransportError.unauthorized("bad or expired phone token")) {
            _ = try ConvexBackend.unwrapHTTPQuery(authErr, statusCode: 560)
        }

        let srvErr = Data(#"{"status":"error","errorMessage":"boom"}"#.utf8)
        #expect(throws: TransportError.server("boom")) {
            _ = try ConvexBackend.unwrapHTTPQuery(srvErr, statusCode: 560)
        }

        #expect(throws: TransportError.network("Server returned HTTP 503.")) {
            _ = try ConvexBackend.unwrapHTTPQuery(Data("unavailable".utf8), statusCode: 503)
        }
    }

    @Test func fakeBackendRunnersSnapshotReturnsCurrentRunners() async throws {
        let backend = FakeBackend(runnerOnline: true)
        let snapshot = try await backend.runnersSnapshot()
        #expect(!snapshot.isEmpty)
        #expect(snapshot.allSatisfy { $0.isOnline(at: .now) })
    }
}
