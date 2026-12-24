package com.mikerosoft.threadbear.android.ui

import android.provider.Settings
import android.text.format.DateFormat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mikerosoft.threadbear.kit.NoteButton
import com.mikerosoft.threadbear.kit.NoteKind
import com.mikerosoft.threadbear.kit.NoteTime
import com.mikerosoft.threadbear.kit.NoteView
import java.time.Instant
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin

// A runner's note in the transcript: a pill on a thin line across the
// column, with the note's icon in its kind's colour, a bold headline, a few
// words and the time. Tapped, the line bends down round a box under the pill
// with the whole sentence and the facts it names side by side. It springs
// open with a little overshoot and the icon gives a small rock (a shake for a
// warning); with the phone's animations off it snaps. Mike picked the look on
// 18 Dec 2026 (the Mac's rows/note.rs; mockups in misc/notes-mockups). The
// wait line between turns and a schedule's message are pills too; a
// schedule's opens into the same box with its message in it (Mike, option A
// of review 8e97aa7f, 19 Dec 2026). What can be done about a note (Wake now,
// Should've shown me, an Out of note's Move to…) sits bottom right in its
// box, the layout Mike picked ("L3").

private val PILL_HEIGHT = 26.dp
private val BOX_RADIUS = 14.dp

/** A kind's colour (the Mac's `note_tint`). */
@Composable
private fun noteTint(kind: NoteKind, warning: Boolean): Color {
    val dark = isSystemInDarkTheme()
    fun pick(onDark: Long, onLight: Long) = Color(if (dark) onDark else onLight)
    if (warning) return pick(0xFFFFB340, 0xFFB06D00)
    return when (kind) {
        NoteKind.HIBERNATE, NoteKind.SCHEDULE -> pick(0xFFA594FF, 0xFF6B5BD6)
        NoteKind.WAKE -> pick(0xFFFFD04D, 0xFFA57C00)
        NoteKind.INBOX, NoteKind.MESSAGE -> pick(0xFF64B5FF, 0xFF1F6FD1)
        NoteKind.LOGIN -> pick(0xFF30D158, 0xFF248A3D)
        NoteKind.FOLDER -> pick(0xFF4CC9F0, 0xFF0B7FA3)
        NoteKind.MODEL -> pick(0xFFFF6FB5, 0xFFC2307A)
        NoteKind.OUTSIDE, NoteKind.LIFTED -> pick(0xFFFFA36C, 0xFFB35A1F)
        NoteKind.LATER, NoteKind.ARCHIVE, NoteKind.SAVED, NoteKind.OTHER -> pick(0xFFA1A1A6, 0xFF6E6E73)
    }
}

// A warning keeps its own icon in amber; only one with nothing more specific
// gets the triangle (as on the Mac).
private fun noteIcon(view: NoteView): ImageVector = if (view.warning && view.kind == NoteKind.OTHER) Line.Alert else when (view.kind) {
    NoteKind.HIBERNATE -> Line.Moon
    NoteKind.SCHEDULE -> Line.Calendar
    NoteKind.WAKE -> Line.Sun
    NoteKind.LATER -> Line.Clock
    NoteKind.ARCHIVE -> Line.Archive
    NoteKind.INBOX -> Line.Inbox
    NoteKind.LOGIN -> Line.Key
    NoteKind.MODEL -> Line.Cpu
    NoteKind.FOLDER -> Line.Folder
    NoteKind.OUTSIDE -> Line.ShieldAlert
    NoteKind.LIFTED -> Line.LockOpen
    NoteKind.SAVED -> Line.Bookmark
    NoteKind.MESSAGE -> Line.Mail
    NoteKind.OTHER -> Line.Info
}

/** The phone's "Remove animations" (animator duration scale 0). */
@Composable
fun animationsOff(): Boolean {
    val resolver = LocalContext.current.contentResolver
    return remember(resolver) { Settings.Global.getFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f }
}

/**
 * Every note that opens starts open: the parity run's emulator sets it
 * (MainActivity, `notesOpen`), so a note's whole sentence is on the screen
 * for its check to read, as the iPhone's `-ThreadbearNotesOpen` does.
 */
object NotesStartOpen {
    @Volatile var on = false
}

/**
 * A note on its line. `key` keeps it open while it scrolls away. `body`
 * (a schedule's message, drawn as a reply's words) goes in the box in place
 * of the note's plain sentence, above its facts, as the Mac's `note_box`
 * does since 19 Dec 2026; it's only composed while the box is open.
 * `buttons` go bottom right in the box, and `press` is what tapping one
 * does (it doesn't fold the box).
 */
@Composable
fun NoteLine(
    view: NoteView, at: Instant?, key: String, body: (@Composable () -> Unit)? = null,
    buttons: List<NoteButton> = emptyList(), press: (NoteButton) -> Unit = {},
    // A follow-up's note opens the thread it was started in, in place of a box.
    link: (() -> Unit)? = null,
) {
    val boxes = view.opens && link == null
    var open by rememberSaveable(key) { mutableStateOf(NotesStartOpen.on) }
    val expanded = boxes && open
    val still = animationsOff()
    val t by animateFloatAsState(
        if (expanded) 1f else 0f,
        if (still) snap<Float>() else spring<Float>(dampingRatio = 0.65f, stiffness = 340f),
        label = "note",
    )
    val settled = t.coerceIn(0f, 1f)
    val tint = noteTint(view.kind, view.warning)
    val edge = lerp(MaterialTheme.colorScheme.outlineVariant, tint.copy(alpha = 0.32f), settled)
    val fill = tint.copy(alpha = 0.045f * settled)
    val context = LocalContext.current
    val time = at?.let { NoteTime.label(it, Instant.now(), clock24 = DateFormat.is24HourFormat(context)) }
    val toggle: (() -> Unit)? = link ?: if (boxes) ({ open = !open }) else null
    val tap = when {
        link != null -> "Open the new thread"
        !boxes -> null
        body != null -> if (expanded) "Hide the message" else "Show the message"
        else -> if (expanded) "Hide the details" else "Show the details"
    }
    Box(Modifier.fillMaxWidth().padding(top = 4.dp, bottom = 4.dp + 6.dp * settled)) {
        // The box: the line across the column is its top edge, and its sides
        // and bottom come in as it opens.
        Box(
            Modifier.padding(top = PILL_HEIGHT / 2).fillMaxWidth().heightIn(min = 1.dp)
                .drawBehind { drawFrame(edge, fill, settled, BOX_RADIUS.toPx()) },
        ) {
            if (boxes && t > 0.001f) NoteBox(view, body, time, buttons, press, tint, t, Modifier.revealed(t))
        }
        // Nearly the column's width, so a long note keeps more of its words
        // (Mike's pick, 20 Dec 2026): just a stub of line shows at each end.
        BoxWithConstraints(Modifier.fillMaxWidth().height(PILL_HEIGHT), contentAlignment = Alignment.Center) {
            NotePill(view, time, tint, settled, boxes, link != null, tap, if (boxes) expanded else null, toggle, Modifier.widthIn(max = maxWidth - 8.dp))
        }
    }
}

/** Shows the top `shown` of what it holds, so the box grows open (and overshoots a little with the spring). */
private fun Modifier.revealed(shown: Float) = clipToBounds().layout { measurable, constraints ->
    val placeable = measurable.measure(constraints.copy(minHeight = 0, maxHeight = Constraints.Infinity))
    val height = (placeable.height * shown.coerceAtLeast(0f)).roundToInt()
    layout(placeable.width, height) { placeable.placeRelative(0, 0) }
}

/** The line, then the box round what opened: its top edge drawn in full, its sides and bottom fading in. */
private fun DrawScope.drawFrame(edge: Color, fill: Color, settled: Float, radius: Float) {
    val stroke = 1.dp.toPx()
    val half = stroke / 2
    if (settled <= 0.001f) {
        drawLine(edge, Offset(0f, half), Offset(size.width, half), stroke)
        return
    }
    val box = Rect(half, half, size.width - half, size.height - half)
    val r = min(radius * settled, min(box.width, box.height) / 2)
    drawPath(Path().apply { addRoundRect(RoundRect(box, CornerRadius(r))) }, fill)
    val top = Path().apply {
        moveTo(box.left, box.top + r)
        arcTo(Rect(box.left, box.top, box.left + 2 * r, box.top + 2 * r), 180f, 90f, false)
        lineTo(box.right - r, box.top)
        arcTo(Rect(box.right - 2 * r, box.top, box.right, box.top + 2 * r), 270f, 90f, false)
    }
    drawPath(top, edge, style = Stroke(stroke))
    val rest = Path().apply {
        moveTo(box.right, box.top + r)
        lineTo(box.right, box.bottom - r)
        arcTo(Rect(box.right - 2 * r, box.bottom - 2 * r, box.right, box.bottom), 0f, 90f, false)
        lineTo(box.left + r, box.bottom)
        arcTo(Rect(box.left, box.bottom - 2 * r, box.left + 2 * r, box.bottom), 90f, 90f, false)
        lineTo(box.left, box.top + r)
    }
    drawPath(rest, edge.copy(alpha = edge.alpha * settled), style = Stroke(stroke))
}

/**
 * The pill on the line: icon, headline, a few words and a chevron. `settled`
 * runs 0 (closed) to 1 (open). A note that opens shows its time in the box
 * instead, leaving the words more room; one that doesn't keeps it here.
 */
@Composable
private fun NotePill(
    view: NoteView, time: String?, tint: Color, settled: Float, opens: Boolean, links: Boolean, tap: String?, expanded: Boolean?,
    toggle: (() -> Unit)?, modifier: Modifier,
) {
    val colors = MaterialTheme.colorScheme
    val faint = LocalSignals.current.faint
    val dark = isSystemInDarkTheme()
    val warning = view.warning
    val edge = lerp(if (warning) tint.copy(alpha = 0.35f) else colors.outline, tint.copy(alpha = 0.4f), settled)
    val fill = if (warning) tint.copy(alpha = if (dark) 0.1f else 0.08f) else colors.surfaceContainer
    val said = listOfNotNull(view.pillText, time).joinToString(", ")
    Row(
        modifier.height(PILL_HEIGHT)
            // The page behind, so the line stops at the pill's edges.
            .background(colors.background, CircleShape).clip(CircleShape).background(fill).border(1.dp, edge, CircleShape)
            .then(if (toggle != null) Modifier.clickable(onClickLabel = tap, role = Role.Button, onClick = toggle) else Modifier)
            .semantics(mergeDescendants = true) {
                contentDescription = said
                if (expanded != null) stateDescription = if (expanded) "Open" else "Closed"
            }
            .padding(horizontal = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        // The icon rocks (a warning shakes) as the box moves, and sits still at either end.
        Icon(
            noteIcon(view), null,
            Modifier.size(13.dp).graphicsLayer {
                if (warning) translationX = sin(settled * 3 * PI).toFloat() * 2.dp.toPx()
                else rotationZ = -20f * sin(settled * PI).toFloat()
            },
            tint = tint,
        )
        Text(
            buildAnnotatedString {
                withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = if (warning) tint else colors.onSurface.copy(alpha = 0.88f))) { append(view.headline) }
                view.detail?.let { withStyle(SpanStyle(color = colors.onSurfaceVariant)) { append("\u2002"); append(it) } }
            },
            Modifier.weight(1f, fill = false), fontSize = 12.sp, lineHeight = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
        )
        if (time != null && !opens) Text("· $time", fontSize = 12.sp, lineHeight = 16.sp, color = faint, maxLines = 1, softWrap = false)
        if (opens) Icon(Line.ChevronRight, null, Modifier.size(11.dp).rotate(90f * settled), tint = faint)
        if (links) Icon(Line.ArrowUpRight, null, Modifier.size(11.dp), tint = faint)
    }
}

/**
 * What the opened box holds, left-aligned: the whole sentence (or a
 * message's own words, `body`), then what it names side by side, wrapping,
 * with the time bottom left and the buttons bottom right. Fades in behind the spring (`shown`).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun NoteBox(
    view: NoteView, body: (@Composable () -> Unit)?, time: String?, buttons: List<NoteButton>, press: (NoteButton) -> Unit, tint: Color,
    shown: Float, modifier: Modifier,
) {
    val words = (shown - 0.2f).coerceIn(0f, 0.8f) / 0.8f
    val below = (shown - 0.35f).coerceIn(0f, 0.65f) / 0.65f
    val secondary = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.72f)
    val faint = LocalSignals.current.faint
    Column(modifier.fillMaxWidth().padding(start = 18.dp, end = 18.dp, top = PILL_HEIGHT / 2 + 10.dp, bottom = 14.dp)) {
        val rise = Modifier.graphicsLayer { alpha = words; translationY = (words - 1f) * 4.dp.toPx() }
        // A switch note's card can leave the box no sentence: its facts say it all.
        val said = body != null || view.full.isNotBlank()
        if (body != null) Box(rise.fillMaxWidth()) { body() }
        else if (said) Text(view.full, rise, fontSize = 12.5.sp, lineHeight = 19.sp, color = secondary)
        if (view.facts.isNotEmpty() || time != null || buttons.isNotEmpty()) {
            Row(
                Modifier.padding(top = if (said) 10.dp else 0.dp).fillMaxWidth().graphicsLayer { alpha = below; translationY = (below - 1f) * 4.dp.toPx() },
                verticalAlignment = Alignment.Bottom,
                horizontalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                // What it names, then the time bottom left (the closed pill
                // leaves it out).
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (view.facts.isNotEmpty()) FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(22.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        for (fact in view.facts) Column(Modifier.widthIn(max = 280.dp)) {
                            Text(fact.label, fontSize = 10.5.sp, lineHeight = 14.sp, color = faint)
                            Text(fact.value, fontSize = 12.sp, lineHeight = 17.sp, color = secondary)
                        }
                    }
                    if (time != null) Text(time, fontSize = 10.5.sp, lineHeight = 14.sp, color = faint, maxLines = 1, softWrap = false)
                }
                if (buttons.isNotEmpty()) Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    buttons.forEachIndexed { i, button -> NoteBoxButton(button, first = i == 0, tint) { press(button) } }
                }
            }
        }
    }
}

/** One of a box's buttons: the first in the note's colour, the rest plain (the Mac's `note_box`). */
@Composable
private fun NoteBoxButton(button: NoteButton, first: Boolean, tint: Color, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(7.dp)
    Box(
        Modifier.clip(shape)
            .background(if (first) tint.copy(alpha = 0.22f) else colors.onSurface.copy(alpha = 0.08f))
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = button.label }
            .padding(horizontal = 11.dp, vertical = 5.dp),
    ) {
        // Said once, as the button's description.
        Text(button.label, Modifier.clearAndSetSemantics {}, fontSize = 12.sp, lineHeight = 16.sp, color = colors.onSurface.copy(alpha = 0.9f), maxLines = 1, softWrap = false)
    }
}
