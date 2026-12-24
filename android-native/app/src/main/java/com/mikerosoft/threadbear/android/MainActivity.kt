package com.mikerosoft.threadbear.android

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import com.mikerosoft.threadbear.android.ui.InboxScreen
import com.mikerosoft.threadbear.android.ui.NewTaskScreen
import com.mikerosoft.threadbear.android.ui.NewThreadScreen
import com.mikerosoft.threadbear.android.ui.NotesStartOpen
import com.mikerosoft.threadbear.android.ui.RunnerOrderScreen
import com.mikerosoft.threadbear.android.ui.SettingsScreen
import com.mikerosoft.threadbear.android.ui.TasksScreen
import com.mikerosoft.threadbear.android.ui.LocalPageForward
import com.mikerosoft.threadbear.android.ui.rememberPageForward
import com.mikerosoft.threadbear.android.ui.PairScreen
import com.mikerosoft.threadbear.android.ui.ThreadScreen
import com.mikerosoft.threadbear.android.ui.ThreadbearTheme
import kotlinx.coroutines.flow.MutableStateFlow
import com.mikerosoft.threadbear.kit.PairingSource

val LocalModel = staticCompositionLocalOf<AppModel> { error("No model") }
val LocalSnackbar = staticCompositionLocalOf { SnackbarHostState() }

class MainActivity : ComponentActivity() {
    private val model get() = (application as ThreadbearApplication).model
    /** A thread to open, from a notification or a debug launch. */
    private val openThread = MutableStateFlow<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        // Not from Recents: that relaunches the task's first intent, a notification
        // tapped long ago, which would open its thread again.
        if (savedInstanceState == null && intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) handle(intent)
        setContent {
            ThreadbearTheme(accent = model.accentChoice) {
                val snackbar = remember { SnackbarHostState() }
                CompositionLocalProvider(LocalModel provides model, LocalSnackbar provides snackbar) {
                    Root(model, openThread)
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        // Notifications allowed in Settings since the prompt was turned down:
        // register now rather than on the next launch.
        model.registerPush()
        // A newer release on GitHub (at most every six hours, github release builds only).
        Updates.check(lifecycleScope)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    private fun handle(intent: Intent?) {
        val data = intent?.dataString
        // No intent filter takes these any more (Daybreak 127), but another
        // app can still name this activity outright: refused, saying to scan.
        if (data != null && data.startsWith("threadbear://pair")) {
            if (!model.ask(data, PairingSource.OPENED)) model.note("That isn't a pairing link Threadbear can use.")
        }
        // The parity run's emulator (debug builds only; AppModel.pairForParity).
        if (BuildConfig.ALLOW_LOCAL) {
            val url = intent?.getStringExtra("parityUrl")
            val token = intent?.getStringExtra("parityToken")
            if (url != null && token != null) model.pairForParity(url, token)
            if (intent?.getBooleanExtra("notesOpen", false) == true) NotesStartOpen.on = true
        }
        Push.validThreadId(intent?.getStringExtra("threadId"))?.let { openThread.value = it }
    }
}

@Composable
private fun Root(model: AppModel, openThread: MutableStateFlow<String?>) {
    val pairing by model.pairing.collectAsStateWithLifecycle()
    val pending by model.pendingPair.collectAsStateWithLifecycle()
    val snackbar = LocalSnackbar.current
    LaunchedEffect(Unit) { model.notes.collect { snackbar.showSnackbar(it) } }

    if (pairing == null) {
        PairScreen()
    } else {
        AskForNotifications(model)
        val nav = rememberNavController()
        val open by openThread.collectAsStateWithLifecycle()
        LaunchedEffect(open) {
            open?.let {
                // Pushed over whatever's open, unless it's that thread already. Single
                // top would reuse an open thread's page for this one, its typed reply,
                // photos and dictation with it, so Send posted them to the wrong thread.
                if (nav.currentBackStackEntry?.arguments?.getString("id") != it) nav.openThread(it)
                openThread.value = null
            }
        }
        // A thread that started soon after it was asked for opens, as the iPhone's
        // sheet used to wait to do, unless you've gone into another meanwhile.
        val started by model.shell.justStarted.collectAsStateWithLifecycle()
        LaunchedEffect(started) {
            val id = started ?: return@LaunchedEffect
            model.shell.justStarted.value = null
            if (nav.currentDestination?.route == "inbox" && java.time.Instant.now() < model.shell.justStartedUntil) nav.openThread(id)
        }
        // Forward to the thread last backed out of, for a swipe left on a thread.
        CompositionLocalProvider(LocalPageForward provides rememberPageForward(nav)) {
        NavHost(nav, startDestination = "inbox") {
            composable("inbox") { entry ->
                InboxScreen(
                    open = { id -> nav.fromTop(entry) { openThread(id) } },
                    newThread = { nav.fromTop(entry) { navigate("new") { launchSingleTop = true } } },
                    settings = { nav.fromTop(entry) { navigate("settings") { launchSingleTop = true } } },
                    openTasks = { nav.fromTop(entry) { navigate("tasks") { launchSingleTop = true } } },
                )
            }
            composable("tasks") { entry ->
                TasksScreen(
                    back = { nav.fromTop(entry) { popBackStack() } },
                    newTask = { id -> nav.fromTop(entry) { navigate("tasks/new?runner=${android.net.Uri.encode(id)}") { launchSingleTop = true } } },
                )
            }
            composable("tasks/new?runner={runner}") { entry ->
                NewTaskScreen(entry.arguments?.getString("runner"), close = { nav.fromTop(entry) { popBackStack() } })
            }
            composable("new") { entry ->
                // The thread opens by itself through shell.justStarted (above), once the runner's made it.
                NewThreadScreen(close = { nav.fromTop(entry) { popBackStack() } })
            }
            composable("settings") { entry ->
                SettingsScreen(back = { nav.fromTop(entry) { popBackStack() } }, runnerOrder = { nav.fromTop(entry) { navigate("settings/runners") { launchSingleTop = true } } })
            }
            composable("settings/runners") { entry -> RunnerOrderScreen(back = { nav.fromTop(entry) { popBackStack() } }) }
            composable("thread/{id}") { entry ->
                val context = androidx.compose.ui.platform.LocalContext.current
                LaunchedEffect(entry.arguments?.getString("id")) { entry.arguments?.getString("id")?.let { Push.clear(context, it) } }
                entry.arguments?.getString("id")?.let { ReportViewing(model, it) }
                ThreadScreen(threadId = entry.arguments?.getString("id") ?: "", back = { nav.fromTop(entry) { popBackStack() } },
                    open = { id -> nav.fromTop(entry) { openThread(id) } })
            }
        }
        }
    }

    pending?.let { request ->
        AlertDialog(
            onDismissRequest = { model.cancelPair() },
            title = { Text(breakable(request.title, request.host), style = MaterialTheme.typography.titleLarge) },
            text = { Text(breakable(request.message, request.host)) },
            confirmButton = { TextButton(onClick = { model.acceptPair(request) }) { Text("Pair") } },
            dismissButton = { TextButton(onClick = { model.cancelPair() }) { Text("Cancel") } },
        )
    }
}

/**
 * Tells the backend this thread is on screen while its page is the one in
 * front and the app is resumed, again every 30 seconds, so its pushes skip
 * this phone (phone:setViewing). Leaving the thread, the app going to the
 * background or the screen locking stops the page's RESUMED state, which
 * clears it; a killed app stops counting after 90 seconds by itself.
 */
@Composable
private fun ReportViewing(model: AppModel, threadId: String) {
    val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(threadId, lifecycle) {
        lifecycle.repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.RESUMED) {
            try {
                while (true) {
                    model.viewing(threadId, open = true)
                    kotlinx.coroutines.delay(30_000)
                }
            } finally {
                model.viewing(threadId, open = false)
            }
        }
    }
}

/**
 * A Convex host is longer than a dialog line, and Android broke it
 * mid-word with the "?" alone on the last line: let it break only after
 * its dots (a zero-width space), and keep what follows it joined on.
 */
private fun breakable(text: String, host: String): String =
    text.replace(host, host.replace(".", ".\u200B") + "\u2060")

/**
 * Asks for notifications once paired, as the iPhone does (and straight
 * after pairing, not only on a later launch), but not for a backend that
 * sends none, and only once: Android doesn't show the prompt again after
 * a no anyway, and Mike finds notifications annoying, so there's no nagging.
 */
@Composable
private fun AskForNotifications(model: AppModel) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val identity by model.identity.collectAsStateWithLifecycle()
    val ask = androidx.activity.compose.rememberLauncherForActivityResult(
        androidx.activity.result.contract.ActivityResultContracts.RequestPermission(),
    ) { granted -> if (granted) model.registerPush() }
    LaunchedEffect(identity) {
        val id = identity ?: return@LaunchedEffect
        if (!Push.available(context) || !Push.sentBy(id) || Push.permitted(context)) return@LaunchedEffect
        val prefs = context.getSharedPreferences("app", android.content.Context.MODE_PRIVATE)
        if (prefs.getBoolean("askedNotifications", false)) return@LaunchedEffect
        prefs.edit().putBoolean("askedNotifications", true).apply()
        if (android.os.Build.VERSION.SDK_INT >= 33) ask.launch(android.Manifest.permission.POST_NOTIFICATIONS)
    }
}

/**
 * Only from the page on top: a second tap while a page slides away (Back
 * twice, X twice, a row tapped twice) went back past the inbox to a blank
 * screen, or opened a thread twice. A page covered meanwhile (a
 * notification's thread over New thread) isn't popped from under it.
 */
private fun androidx.navigation.NavController.fromTop(entry: androidx.navigation.NavBackStackEntry, go: androidx.navigation.NavController.() -> Unit) {
    if (currentBackStackEntry?.id == entry.id) go()
}

/**
 * Every way into a thread goes through here: an id that isn't a thread id
 * (a "/" from odd backend data or a link) would make a route
 * that matches nothing, and navigate() throws on that.
 */
private fun androidx.navigation.NavController.openThread(id: String, options: androidx.navigation.NavOptionsBuilder.() -> Unit = {}) {
    val valid = Push.validThreadId(id) ?: return
    navigate("thread/$valid", options)
}
