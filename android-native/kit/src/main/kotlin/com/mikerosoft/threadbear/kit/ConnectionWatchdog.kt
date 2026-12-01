package com.mikerosoft.threadbear.kit

import java.time.Duration
import java.time.Instant

/**
 * Watches the live `phone:runners` stream and app lifecycle so a silently
 * frozen Convex WebSocket recovers by itself instead of leaving the inbox
 * stuck on "M5 offline since …" (mirrors iOS ConnectionWatchdog.swift).
 *
 * The Rust `MobileConvexClient` can stop delivering live updates without
 * flipping `connected` to `false` (after background suspension, a brief app
 * switch, or a Wi-Fi/cellular handoff). Because every online runner sends a
 * heartbeat every 60 s, silence past [ONLINE_STALL_AFTER] triggers a one-shot
 * `phone:runners` probe (with [PROBE_TIMEOUT]). If the probe times out, fails,
 * or returns newer runner timestamps than the live stream has delivered, the
 * app rebuilds the Convex client. If the probe answers promptly with the same
 * stale timestamps, the Macs really are asleep and no reconnect churn happens.
 */
class ConnectionWatchdog(isForeground: Boolean = true) {
    enum class Action { NONE, PROBE, RECONNECT }

    sealed class ProbeResult {
        data class Answered(val runners: List<PhoneRunner>) : ProbeResult()
        data object Failed : ProbeResult()
        data object Unauthorized : ProbeResult()
    }

    var isForeground: Boolean = isForeground
        private set
    var isProbing: Boolean = false
        private set
    var stoppedForAuth: Boolean = false
        private set
    var consecutiveAutoReconnects: Int = 0
        private set

    private var connectionStartedAt: Instant? = null
    private var lastDeliveryAt: Instant? = null
    private var lastProbeAt: Instant? = null
    private var lastReconnectAt: Instant? = null
    private var backgroundedAt: Instant? = null
    private var sawOnlineOnConnection = false
    private var pendingNetworkReconnect = false
    private var deliveryDuringProbe = false

    fun connectionStarted(now: Instant, automatic: Boolean = false) {
        connectionStartedAt = now
        lastDeliveryAt = null
        lastProbeAt = null
        isProbing = false
        lastReconnectAt = now
        sawOnlineOnConnection = false
        pendingNetworkReconnect = false
        deliveryDuringProbe = false
        if (automatic) {
            consecutiveAutoReconnects = (consecutiveAutoReconnects + 1).coerceAtMost(6)
        } else {
            consecutiveAutoReconnects = 0
            stoppedForAuth = false
        }
    }

    fun authRejected() {
        stoppedForAuth = true
        isProbing = false
        pendingNetworkReconnect = false
    }

    fun reset() {
        connectionStartedAt = null
        lastDeliveryAt = null
        lastProbeAt = null
        lastReconnectAt = null
        backgroundedAt = null
        isProbing = false
        stoppedForAuth = false
        sawOnlineOnConnection = false
        pendingNetworkReconnect = false
        deliveryDuringProbe = false
        consecutiveAutoReconnects = 0
    }

    fun wentToBackground(now: Instant) {
        isForeground = false
        backgroundedAt = now
        isProbing = false
        deliveryDuringProbe = false
    }

    fun cameToForeground(runners: List<PhoneRunner>, connected: Boolean, now: Instant): Action {
        isForeground = true
        val since = backgroundedAt
        backgroundedAt = null
        val hadNetworkChange = pendingNetworkReconnect
        pendingNetworkReconnect = false

        if (connectionStartedAt == null || stoppedForAuth) return Action.NONE

        if (since != null) {
            val away = Duration.between(since, now)
            if (away.isNegative || away > BACKGROUND_RECONNECT_AFTER) {
                return Action.RECONNECT
            }
        }
        if (hadNetworkChange) {
            return Action.RECONNECT
        }
        return tick(runners, connected, now)
    }

    fun networkChanged(now: Instant): Action {
        if (connectionStartedAt == null || stoppedForAuth) return Action.NONE
        if (!isForeground) {
            pendingNetworkReconnect = true
            return Action.NONE
        }
        consecutiveAutoReconnects = 0
        val last = lastReconnectAt
        if (last != null) {
            val elapsed = Duration.between(last, now)
            if (!elapsed.isNegative && elapsed < NETWORK_RECONNECT_COOLDOWN) {
                // Remember the network change so the next tick reconnects once cooldown
                // expires if no live delivery arrived in the meantime.
                pendingNetworkReconnect = true
                return Action.NONE
            }
        }
        pendingNetworkReconnect = false
        return Action.RECONNECT
    }

    fun runnersDelivered(runners: List<PhoneRunner>, now: Instant) {
        lastDeliveryAt = now
        // Live deliveries resumed: drop any earlier probe cooldown so a later stall
        // is still caught at ONLINE_STALL_AFTER (150 s), before the 180 s offline banner.
        lastProbeAt = null
        pendingNetworkReconnect = false
        if (isProbing) deliveryDuringProbe = true
        consecutiveAutoReconnects = 0
        if (runners.any { it.isOnline(now) }) {
            sawOnlineOnConnection = true
        }
    }

    fun tick(runners: List<PhoneRunner>, connected: Boolean, now: Instant): Action {
        val startedAt = connectionStartedAt ?: return Action.NONE
        if (!isForeground || isProbing || stoppedForAuth) return Action.NONE

        if (pendingNetworkReconnect) {
            val last = lastReconnectAt
            val cooledDown = last == null || run {
                val elapsed = Duration.between(last, now)
                elapsed.isNegative || elapsed >= NETWORK_RECONNECT_COOLDOWN
            }
            if (cooledDown) {
                pendingNetworkReconnect = false
                return Action.RECONNECT
            }
            return Action.NONE
        }

        val prevProbe = lastProbeAt
        if (prevProbe != null) {
            val sinceProbe = Duration.between(prevProbe, now)
            if (sinceProbe.isNegative) {
                lastProbeAt = now
                return Action.NONE
            }
            if (sinceProbe < OFFLINE_PROBE_INTERVAL) return Action.NONE
        }

        val deliveredAt = lastDeliveryAt
        if (deliveredAt == null) {
            val sinceStart = Duration.between(startedAt, now)
            if (sinceStart.isNegative) {
                connectionStartedAt = now
                return Action.NONE
            }
            val threshold = if (connected) initialDeliveryThreshold() else OFFLINE_PROBE_INTERVAL
            if (sinceStart < threshold) return Action.NONE
            isProbing = true
            deliveryDuringProbe = false
            return Action.PROBE
        }

        val sinceDelivery = Duration.between(deliveredAt, now)
        if (sinceDelivery.isNegative) {
            lastDeliveryAt = now
            return Action.NONE
        }

        val anyOnline = runners.any { it.isOnline(now) }
        if (anyOnline || sawOnlineOnConnection) {
            val newestSeenAt = runners.maxOfOrNull { it.lastSeenAt }
            val agedPastOnlineStall = sinceDelivery >= MIN_DELIVERY_AGE_BEFORE_PROBE &&
                newestSeenAt != null &&
                Duration.between(newestSeenAt, now) >= ONLINE_STALL_AFTER
            if (sinceDelivery < ONLINE_STALL_AFTER && !agedPastOnlineStall) return Action.NONE
        } else {
            if (sinceDelivery < OFFLINE_PROBE_INTERVAL) return Action.NONE
        }
        isProbing = true
        deliveryDuringProbe = false
        return Action.PROBE
    }

    fun probeFinished(result: ProbeResult, currentRunners: List<PhoneRunner>, now: Instant): Action {
        val sawLiveDelivery = deliveryDuringProbe
        isProbing = false
        deliveryDuringProbe = false
        if (result is ProbeResult.Unauthorized) {
            authRejected()
            return Action.NONE
        }
        // A live delivery arrived while the probe was in flight, proving the
        // WebSocket is alive: ignore the slower or failed probe result so we
        // don't tear down a healthy socket, overwrite sawOnlineOnConnection,
        // or reinstate the 5-minute probe cooldown.
        if (sawLiveDelivery) {
            return Action.NONE
        }
        lastProbeAt = now
        return when (result) {
            is ProbeResult.Unauthorized -> {
                authRejected()
                Action.NONE
            }
            is ProbeResult.Failed -> if (!stoppedForAuth && canAutoReconnect(now)) Action.RECONNECT else Action.NONE
            is ProbeResult.Answered -> {
                if (stoppedForAuth) return Action.NONE
                val missedLiveDelivery = lastDeliveryAt == null || hasNewerRunners(result.runners, currentRunners)
                if (missedLiveDelivery) {
                    if (canAutoReconnect(now)) Action.RECONNECT else Action.NONE
                } else {
                    sawOnlineOnConnection = result.runners.any { it.isOnline(now) }
                    Action.NONE
                }
            }
        }
    }

    private fun initialDeliveryThreshold(): Duration {
        val multiplier = 1L shl consecutiveAutoReconnects.coerceAtMost(4)
        val candidate = INITIAL_DELIVERY_TIMEOUT.multipliedBy(multiplier)
        return if (candidate < OFFLINE_PROBE_INTERVAL) candidate else OFFLINE_PROBE_INTERVAL
    }

    private fun canAutoReconnect(now: Instant): Boolean {
        val last = lastReconnectAt ?: return true
        val elapsed = Duration.between(last, now)
        return elapsed.isNegative || elapsed >= MIN_RECONNECT_GAP
    }

    companion object {
        val BACKGROUND_RECONNECT_AFTER: Duration = Duration.ofSeconds(5)
        val PROBE_TIMEOUT: Duration = Duration.ofSeconds(10)
        val ONLINE_STALL_AFTER: Duration = Duration.ofSeconds(150)
        val MIN_DELIVERY_AGE_BEFORE_PROBE: Duration = Duration.ofSeconds(15)
        val OFFLINE_PROBE_INTERVAL: Duration = Duration.ofSeconds(300)
        val INITIAL_DELIVERY_TIMEOUT: Duration = Duration.ofSeconds(30)
        val MIN_RECONNECT_GAP: Duration = Duration.ofSeconds(10)
        val NETWORK_RECONNECT_COOLDOWN: Duration = Duration.ofSeconds(2)

        fun hasNewerRunners(fresh: List<PhoneRunner>, current: List<PhoneRunner>): Boolean {
            if (current.isEmpty()) return fresh.isNotEmpty()
            val currentById = LinkedHashMap<String, PhoneRunner>(current.size)
            for (r in current) currentById.putIfAbsent(r.runnerId, r)
            if (fresh.size != currentById.size) return true
            for (runner in fresh) {
                val old = currentById[runner.runnerId] ?: return true
                if (runner.lastSeenAt.isAfter(old.lastSeenAt)) return true
            }
            return false
        }
    }
}
