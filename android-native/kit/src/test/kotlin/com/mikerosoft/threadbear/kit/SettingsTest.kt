package com.mikerosoft.threadbear.kit

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive

class SettingsTest {
    private fun runner(id: String, secondsAgo: Long = 10, placed: Boolean? = null) =
        PhoneRunner(id, id.uppercase(), lastSeenAt = NOW.minusSeconds(secondsAgo), placed = placed)

    @Test fun notifyModesReadAndSayTheMacWords() {
        assertEquals(NotifyMode.ALWAYS, NotifyMode.of("always"))
        // Nothing saved yet, or a word this build doesn't know: away.
        assertEquals(NotifyMode.AWAY, NotifyMode.of(null))
        assertEquals(NotifyMode.AWAY, NotifyMode.of("sometimes"))
        assertEquals(listOf("When I'm away from the Mac", "Always", "Never"), NotifyMode.entries.map { it.label })
    }

    @Test fun aDraggedOrderHoldsUntilTheBackendAgrees() {
        val list = listOf(runner("laptop"), runner("mac-mini"), runner("cloud"))
        val dragged = listOf("cloud", "laptop", "mac-mini")
        // A heartbeat from before the backend had it: still the dragged order.
        val early = RunnerOrder.receive(list, dragged)
        assertFalse(early.caughtUp)
        assertEquals(dragged, early.runners.map { it.runnerId })
        assertTrue(early.runners.all { it.placed == true })
        // Back in that order: the backend's list, and the pending order let go.
        val agreed = RunnerOrder.receive(dragged.map { runner(it) }, dragged)
        assertTrue(agreed.caughtUp)
        assertEquals(dragged, agreed.runners.map { it.runnerId })
    }

    @Test fun aNewRunnerMeanwhileGoesAtTheEnd() {
        val list = listOf(runner("phone"), runner("laptop"), runner("mac-mini"))
        val got = RunnerOrder.receive(list, listOf("mac-mini", "laptop"))
        assertEquals(listOf("mac-mini", "laptop", "phone"), got.runners.map { it.runnerId })
        assertNull(got.runners.last().placed)
        // A runner gone from the list doesn't hold it up.
        assertTrue(RunnerOrder.receive(listOf(runner("laptop")), listOf("mac-mini", "laptop")).caughtUp)
    }

    @Test fun noDragIsTheBackendsList() {
        val list = listOf(runner("b"), runner("a"))
        assertEquals(list, RunnerOrder.receive(list, null).runners)
        assertEquals(listOf(true, true), RunnerOrder.placed(list).map { it.placed })
    }

    @Test fun offlineOnlyOnceEveryRunnerIs() {
        assertNull(RunnerOrder.offlineText(emptyList(), NOW))
        assertNull(RunnerOrder.offlineText(listOf(runner("laptop", 600), runner("mac-mini")), NOW))
        val one = RunnerOrder.offlineText(listOf(runner("laptop", 600)), NOW)!!
        assertTrue(one.startsWith("Mac offline since "), one)
        val two = RunnerOrder.offlineText(listOf(runner("laptop", 900), runner("mac-mini", 600)), NOW)!!
        assertTrue(two.startsWith("MAC-MINI offline since "), two)
        assertEquals("Online", RunnerOrder.status(runner("laptop"), NOW))
        assertTrue(RunnerOrder.status(runner("laptop", 600), NOW).startsWith("Last seen "))
    }

    @Test fun settingsCallsCarryTheirArguments() = runTest {
        val t = FakeTransport()
        t.mutations = { _, _ -> "null" }
        val b = PhoneBackend(t, "x")
        b.setNotifications("tok", NotifyMode.OFF)
        b.setRunnerOrder(listOf("a", "b"))
        assertEquals(listOf("phone:setNotifications", "phone:setRunnerOrder"), t.calls.map { it.first })
        assertEquals("\"off\"", t.calls[0].second["notify"].toString())
        assertEquals("\"tok\"", t.calls[0].second["apnsToken"].toString())
        assertEquals("""["a","b"]""", t.calls[1].second["runnerIds"].toString())
    }

    @Test fun starredModelsQueryAndMutationCarryWireArgs() = runTest {
        val t = FakeTransport()
        t.subscriptions = { name, _ ->
            if (name != "phone:starredModels") emptyList()
            else listOf(
                "null",
                """{"models":["opencode:google/gemini-4-neon","codex:gpt-6.2-sol"],"rev":1}""",
                """{"models":[],"rev":2}""",
            )
        }
        t.mutations = { _, _ -> """{"models":["opencode:google/gemini-4-neon"],"rev":1}""" }
        val b = PhoneBackend(t, "x")
        val seen = mutableListOf<StarredModelsSnapshot?>()
        b.starredModels().collect { seen.add(it) }
        assertEquals(
            listOf(
                null,
                StarredModelsSnapshot(listOf("opencode:google/gemini-4-neon", "codex:gpt-6.2-sol"), 1),
                StarredModelsSnapshot(emptyList(), 2),
            ),
            seen,
        )
        val saved = b.setStarredModels(listOf("opencode:google/gemini-4-neon"), onlyIfUnset = true)
        assertEquals(StarredModelsSnapshot(listOf("opencode:google/gemini-4-neon"), 1), saved)
        assertEquals("phone:setStarredModels", t.calls.last().first)
        assertEquals("""["opencode:google/gemini-4-neon"]""", t.calls.last().second["models"].toString())
        assertEquals("true", t.calls.last().second["onlyIfUnset"].toString())
    }

    @Test fun webPushRegistrationAndTheVapidKey() = runTest {
        val t = FakeTransport()
        t.mutations = { _, _ -> "null" }
        t.actions = { _, _ -> """{"vapid":"BKey_-1"}""" }
        val b = PhoneBackend(t, "x")
        assertEquals("BKey_-1", b.webPushKey())
        b.registerDevice("https://ntfy.sh/upX", "production", "webpush", "k", WebPush.Keys("p", "a"))
        assertEquals(listOf("phone:webPushKey", "phone:registerDevice"), t.calls.map { it.first })
        assertEquals("\"x\"", t.calls[0].second["token"].toString())
        val reg = t.calls[1].second
        assertEquals("\"https://ntfy.sh/upX\"", reg["apnsToken"].toString())
        assertEquals("\"webpush\"", reg["platform"].toString())
        assertEquals("""{"p256dh":"p","auth":"a"}""", reg["webPush"].toString())
        // A Firebase registration is as before: no webPush field.
        b.registerDevice("fcm", "production", "android", "k")
        assertEquals(null, t.calls[2].second["webPush"])
    }

    @Test fun userPrefsQueryAndMutationCarryWireArgs() = runTest {
        val t = FakeTransport()
        t.subscriptions = { name, _ ->
            if (name != "phone:userPrefs") emptyList()
            else listOf(
                "null",
                """{"recentSlash":["commit"],"lastPicker":{"poolId":"convex","poolProviders":{"convex":"opencode"},"models":{"opencode":"google/gemini-4-neon"}},"accent":"fur","dictationWords":["Threadbear"],"revs":{"recentSlash":1,"lastPicker":1,"accent":1,"dictationWords":1}}""",
            )
        }
        t.mutations = { _, _ -> """{"accent":"honey","revs":{"accent":2}}""" }
        val b = PhoneBackend(t, "x")
        val seen = mutableListOf<UserPrefsSnapshot?>()
        b.userPrefs().collect { seen.add(it) }
        assertEquals(2, seen.size)
        assertNull(seen[0])
        assertEquals("fur", seen[1]?.accent)
        assertEquals("convex", seen[1]?.lastPicker?.poolId)
        assertEquals(listOf("commit"), seen[1]?.recentSlash)
        assertEquals(listOf("Threadbear"), seen[1]?.dictationWords)

        val saved = b.setUserPrefs(UserPrefsPatch(accent = "honey"), onlyIfUnset = true)
        assertEquals("honey", saved.accent)
        assertEquals(2, saved.rev("accent"))
        assertEquals(listOf("phone:userPrefs", "phone:setUserPrefs"), t.calls.map { it.first })
        assertEquals(mapOf("token" to JsonPrimitive("x")), t.calls[0].second)
        assertEquals(
            mapOf(
                "token" to JsonPrimitive("x"),
                "patch" to parseJson("""{"accent":"honey"}"""),
                "onlyIfUnset" to JsonPrimitive(true),
            ),
            t.calls[1].second,
        )
    }
}
