package com.mikerosoft.threadbear.kit

import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ConnectionWatchdogTest {
    private val t0 = Instant.ofEpochSecond(1_800_000_000)

    private fun runner(id: String, seenAt: Instant) = PhoneRunner(id, id, lastSeenAt = seenAt)

    @Test fun backgroundLongerThanFiveSecondsReconnectsOnReturn() {
        val w = ConnectionWatchdog(isForeground = true)
        w.connectionStarted(t0)
        val list = listOf(runner("m5", t0))
        w.runnersDelivered(list, t0)

        w.wentToBackground(t0.plusSeconds(10))
        assertEquals(ConnectionWatchdog.Action.NONE, w.cameToForeground(list, connected = true, now = t0.plusSeconds(15)))

        w.wentToBackground(t0.plusSeconds(20))
        assertEquals(ConnectionWatchdog.Action.RECONNECT, w.cameToForeground(list, connected = true, now = t0.plusSeconds(26)))
    }

    @Test fun silentStreamWhileRunnerWasOnlineProbesBeforeOfflineBanner() {
        val w = ConnectionWatchdog(isForeground = true)
        w.connectionStarted(t0)
        val list = listOf(runner("m5", t0))
        w.runnersDelivered(list, t0)

        assertEquals(ConnectionWatchdog.Action.NONE, w.tick(list, connected = true, now = t0.plusSeconds(149)))
        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(list, connected = true, now = t0.plusSeconds(150)))
        assertEquals(ConnectionWatchdog.Action.NONE, w.tick(list, connected = true, now = t0.plusSeconds(155)))
        assertEquals(ConnectionWatchdog.Action.RECONNECT, w.probeFinished(ConnectionWatchdog.ProbeResult.Failed, list, t0.plusSeconds(160)))
    }

    @Test fun probeReturningNewerHeartbeatTriggersReconnect() {
        val w = ConnectionWatchdog(isForeground = true)
        w.connectionStarted(t0)
        val stale = listOf(runner("m5", t0))
        w.runnersDelivered(stale, t0)

        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(stale, connected = true, now = t0.plusSeconds(150)))
        val newer = listOf(runner("m5", t0.plusSeconds(120)))
        assertEquals(
            ConnectionWatchdog.Action.RECONNECT,
            w.probeFinished(ConnectionWatchdog.ProbeResult.Answered(newer), stale, t0.plusSeconds(151)),
        )
    }

    @Test fun probeConfirmingMacsAreReallyAsleepDoesNotReconnectAndBacksOffToFiveMinutes() {
        val w = ConnectionWatchdog(isForeground = true)
        w.connectionStarted(t0)
        val asleep = listOf(runner("m5", t0.minusSeconds(600)))
        w.runnersDelivered(asleep, t0)

        assertEquals(ConnectionWatchdog.Action.NONE, w.tick(asleep, connected = true, now = t0.plusSeconds(200)))
        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(asleep, connected = true, now = t0.plusSeconds(300)))
        assertEquals(
            ConnectionWatchdog.Action.NONE,
            w.probeFinished(ConnectionWatchdog.ProbeResult.Answered(asleep), asleep, t0.plusSeconds(301)),
        )
        assertEquals(ConnectionWatchdog.Action.NONE, w.tick(asleep, connected = true, now = t0.plusSeconds(600)))
        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(asleep, connected = true, now = t0.plusSeconds(601)))
    }

    @Test fun networkChangeReconnectsImmediatelyInForegroundOrDefersUntilReturn() {
        val w = ConnectionWatchdog(isForeground = true)
        w.connectionStarted(t0)
        val list = listOf(runner("m5", t0))
        w.runnersDelivered(list, t0)

        assertEquals(ConnectionWatchdog.Action.NONE, w.networkChanged(t0.plusSeconds(1)))
        assertEquals(ConnectionWatchdog.Action.RECONNECT, w.networkChanged(t0.plusSeconds(3)))
        w.connectionStarted(t0.plusSeconds(3))

        // Cooldown defers a network change during the first 2 s instead of dropping it,
        // so the next tick after cooldown still reconnects if no live delivery arrived.
        val offlineStart = ConnectionWatchdog(isForeground = true)
        offlineStart.connectionStarted(t0)
        assertEquals(ConnectionWatchdog.Action.NONE, offlineStart.networkChanged(t0.plusSeconds(1)))
        assertEquals(ConnectionWatchdog.Action.NONE, offlineStart.tick(emptyList(), connected = false, now = t0.plusSeconds(1)))
        assertEquals(ConnectionWatchdog.Action.RECONNECT, offlineStart.tick(emptyList(), connected = false, now = t0.plusSeconds(15)))

        // If a live delivery arrives during the cooldown, the deferred reconnect is cleared.
        val recovered = ConnectionWatchdog(isForeground = true)
        recovered.connectionStarted(t0)
        assertEquals(ConnectionWatchdog.Action.NONE, recovered.networkChanged(t0.plusSeconds(1)))
        recovered.runnersDelivered(list, t0.plusSeconds(2))
        assertEquals(ConnectionWatchdog.Action.NONE, recovered.tick(list, connected = true, now = t0.plusSeconds(15)))

        w.wentToBackground(t0.plusSeconds(10))
        assertEquals(ConnectionWatchdog.Action.NONE, w.networkChanged(t0.plusSeconds(11)))
        assertEquals(ConnectionWatchdog.Action.RECONNECT, w.cameToForeground(list, connected = true, now = t0.plusSeconds(13)))
    }

    @Test fun connectedClientWithNoInitialDeliveryProbesAndBacksOff() {
        val w = ConnectionWatchdog(isForeground = true)
        w.connectionStarted(t0)

        assertEquals(ConnectionWatchdog.Action.NONE, w.tick(emptyList(), connected = false, now = t0.plusSeconds(35)))
        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(emptyList(), connected = true, now = t0.plusSeconds(30)))
        assertEquals(ConnectionWatchdog.Action.RECONNECT, w.probeFinished(ConnectionWatchdog.ProbeResult.Failed, emptyList(), t0.plusSeconds(40)))

        w.connectionStarted(t0.plusSeconds(40), automatic = true)
        assertEquals(1, w.consecutiveAutoReconnects)
        assertEquals(ConnectionWatchdog.Action.NONE, w.tick(emptyList(), connected = true, now = t0.plusSeconds(75)))
        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(emptyList(), connected = true, now = t0.plusSeconds(100)))

        w.runnersDelivered(listOf(runner("m5", t0.plusSeconds(100))), t0.plusSeconds(101))
        assertEquals(0, w.consecutiveAutoReconnects)
    }

    @Test fun unauthorizedProbeStopsAllFutureProbesAndReconnects() {
        val w = ConnectionWatchdog(isForeground = true)
        w.connectionStarted(t0)
        val list = listOf(runner("m5", t0))
        w.runnersDelivered(list, t0)

        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(list, connected = true, now = t0.plusSeconds(150)))
        assertEquals(ConnectionWatchdog.Action.NONE, w.probeFinished(ConnectionWatchdog.ProbeResult.Unauthorized, list, t0.plusSeconds(151)))
        assertFalse(w.isProbing)
        assertTrue(w.stoppedForAuth)

        assertEquals(ConnectionWatchdog.Action.NONE, w.tick(list, connected = true, now = t0.plusSeconds(600)))
        assertEquals(ConnectionWatchdog.Action.NONE, w.networkChanged(t0.plusSeconds(605)))
        w.wentToBackground(t0.plusSeconds(610))
        assertEquals(ConnectionWatchdog.Action.NONE, w.cameToForeground(list, connected = true, now = t0.plusSeconds(630)))

        w.connectionStarted(t0.plusSeconds(640), automatic = false)
        assertFalse(w.stoppedForAuth)
    }

    @Test fun emptyRunnerListStillProbesPeriodicallyForNewlyRegisteredRunners() {
        val w = ConnectionWatchdog(isForeground = true)
        w.connectionStarted(t0)
        w.runnersDelivered(emptyList(), t0)
        assertEquals(ConnectionWatchdog.Action.NONE, w.tick(emptyList(), connected = true, now = t0.plusSeconds(299)))
        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(emptyList(), connected = true, now = t0.plusSeconds(300)))
        val appeared = listOf(runner("m5", t0.plusSeconds(290)))
        assertEquals(
            ConnectionWatchdog.Action.RECONNECT,
            w.probeFinished(ConnectionWatchdog.ProbeResult.Answered(appeared), emptyList(), t0.plusSeconds(301)),
        )
    }

    @Test fun liveDeliveryResetsProbeCooldownForSubsequentStall() {
        val w = ConnectionWatchdog(isForeground = true)
        w.connectionStarted(t0)
        val first = listOf(runner("m5", t0))
        w.runnersDelivered(first, t0)

        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(first, connected = true, now = t0.plusSeconds(150)))
        assertEquals(
            ConnectionWatchdog.Action.NONE,
            w.probeFinished(ConnectionWatchdog.ProbeResult.Answered(first), first, t0.plusSeconds(151)),
        )

        val second = listOf(runner("m5", t0.plusSeconds(160)))
        w.runnersDelivered(second, t0.plusSeconds(160))
        val third = listOf(runner("m5", t0.plusSeconds(220)))
        w.runnersDelivered(third, t0.plusSeconds(220))

        assertEquals(ConnectionWatchdog.Action.NONE, w.tick(third, connected = true, now = t0.plusSeconds(369)))
        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(third, connected = true, now = t0.plusSeconds(370)))
    }

    @Test fun cancelledProbeOnBackgroundDoesNotStartFiveMinuteCooldown() {
        val w = ConnectionWatchdog(isForeground = true)
        w.connectionStarted(t0)
        val list = listOf(runner("m5", t0))
        w.runnersDelivered(list, t0)

        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(list, connected = true, now = t0.plusSeconds(150)))
        w.wentToBackground(t0.plusSeconds(151))
        assertEquals(ConnectionWatchdog.Action.PROBE, w.cameToForeground(list, connected = true, now = t0.plusSeconds(154)))
    }

    @Test fun initialDeliveryWithAgedHeartbeatStillProbesBeforeOfflineBanner() {
        val w = ConnectionWatchdog(isForeground = true)
        w.connectionStarted(t0)
        val aged = listOf(runner("m5", t0.minusSeconds(60)))
        w.runnersDelivered(aged, t0)

        assertEquals(ConnectionWatchdog.Action.NONE, w.tick(aged, connected = true, now = t0.plusSeconds(89)))
        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(aged, connected = true, now = t0.plusSeconds(90)))

        val w2 = ConnectionWatchdog(isForeground = true)
        w2.connectionStarted(t0)
        val veryAged = listOf(runner("m5", t0.minusSeconds(150)))
        w2.runnersDelivered(veryAged, t0)
        assertEquals(ConnectionWatchdog.Action.NONE, w2.tick(veryAged, connected = true, now = t0.plusSeconds(14)))
        assertEquals(ConnectionWatchdog.Action.PROBE, w2.tick(veryAged, connected = true, now = t0.plusSeconds(15)))
    }

    @Test fun liveDeliveryDuringProbeSupersedesStaleOrFailedProbe() {
        val w = ConnectionWatchdog(isForeground = true)
        w.connectionStarted(t0)
        w.runnersDelivered(emptyList(), t0)

        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(emptyList(), connected = true, now = t0.plusSeconds(300)))
        val appeared = listOf(runner("m5", t0.plusSeconds(301)))
        w.runnersDelivered(appeared, t0.plusSeconds(301))

        // Slower probe finishes with the older empty list: no reconnect, no 5-min cooldown.
        assertEquals(
            ConnectionWatchdog.Action.NONE,
            w.probeFinished(ConnectionWatchdog.ProbeResult.Answered(emptyList()), appeared, t0.plusSeconds(302)),
        )
        assertEquals(ConnectionWatchdog.Action.NONE, w.tick(appeared, connected = true, now = t0.plusSeconds(450)))
        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(appeared, connected = true, now = t0.plusSeconds(451)))

        // A failed/timed-out probe does not tear down a WebSocket that delivered live data mid-probe.
        val fresh = listOf(runner("m5", t0.plusSeconds(452)))
        w.runnersDelivered(fresh, t0.plusSeconds(452))
        assertEquals(
            ConnectionWatchdog.Action.NONE,
            w.probeFinished(ConnectionWatchdog.ProbeResult.Failed, fresh, t0.plusSeconds(461)),
        )

        // Unauthorized still stops the watchdog even if a live delivery arrived mid-probe.
        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(fresh, connected = true, now = t0.plusSeconds(602)))
        val fresh2 = listOf(runner("m5", t0.plusSeconds(603)))
        w.runnersDelivered(fresh2, t0.plusSeconds(603))
        assertEquals(
            ConnectionWatchdog.Action.NONE,
            w.probeFinished(ConnectionWatchdog.ProbeResult.Unauthorized, fresh2, t0.plusSeconds(604)),
        )
        assertTrue(w.stoppedForAuth)
    }

    @Test fun liveDeliveryDuringProbeDoesNotReinstateFiveMinuteCooldown() {
        val w = ConnectionWatchdog(isForeground = true)
        w.connectionStarted(t0)
        val first = listOf(runner("m5", t0))
        w.runnersDelivered(first, t0)

        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(first, connected = true, now = t0.plusSeconds(150)))
        val fresh = listOf(runner("m5", t0.plusSeconds(151)))
        w.runnersDelivered(fresh, t0.plusSeconds(151))
        assertEquals(
            ConnectionWatchdog.Action.NONE,
            w.probeFinished(ConnectionWatchdog.ProbeResult.Answered(fresh), fresh, t0.plusSeconds(152)),
        )

        assertEquals(ConnectionWatchdog.Action.NONE, w.tick(fresh, connected = true, now = t0.plusSeconds(300)))
        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(fresh, connected = true, now = t0.plusSeconds(301)))
    }

    @Test fun probeAnsweredBeforeAnyLiveDeliveryTriggersReconnect() {
        val w = ConnectionWatchdog(isForeground = true)
        w.connectionStarted(t0)
        val cached = listOf(runner("m5", t0.minusSeconds(600)))

        assertEquals(ConnectionWatchdog.Action.PROBE, w.tick(cached, connected = true, now = t0.plusSeconds(30)))
        assertEquals(
            ConnectionWatchdog.Action.RECONNECT,
            w.probeFinished(ConnectionWatchdog.ProbeResult.Answered(cached), cached, t0.plusSeconds(31)),
        )
    }
}
