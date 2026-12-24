package com.mikerosoft.threadbear.android.ui

import androidx.compose.animation.core.withInfiniteAnimationFrameMillis
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.mikerosoft.threadbear.kit.PhoneTask
import com.mikerosoft.threadbear.kit.TaskStatus
import com.mikerosoft.threadbear.kit.TaskStatusGroup
import com.mikerosoft.threadbear.kit.TasksStore
import com.mikerosoft.threadbear.kit.isCurrent

/** How long the In progress ring takes to go round. */
private const val TURN_MS = 900L

/**
 * A task's status as its mark, the Mac's shapes: Backlog a dotted ring, To do
 * a plain one, Up next one with a dot, In progress three quarters of one
 * turning, Waiting one with pause bars. `turns`: off where it's a picture of
 * the status and not a task under way (a menu, the activity).
 */
@Composable
fun TaskStatusMark(status: TaskStatus, size: Dp = 22.dp, turns: Boolean = true) {
    val accent = LocalSignals.current.accent
    val done = LocalSignals.current.done
    val grey = MaterialTheme.colorScheme.onSurfaceVariant
    val turning = if (status == TaskStatus.DOING && turns && !animationsOff()) Modifier.turning() else Modifier
    Canvas(Modifier.size(size).then(turning)) {
        // The shapes are on a grid of 14.
        val u = this.size.width / 14
        val r = 5.6f * u
        fun ring(color: Color, effect: PathEffect? = null) = drawCircle(color, r, style = Stroke(1.7f * u, pathEffect = effect))
        fun line(color: Color, x1: Float, y1: Float, x2: Float, y2: Float, width: Float = 1.5f) =
            drawLine(color, Offset(x1 * u, y1 * u), Offset(x2 * u, y2 * u), width * u, StrokeCap.Round)
        when (status) {
            TaskStatus.BACKLOG -> {
                // Ten dashes, so the last meets the first evenly.
                val step = (2 * Math.PI * r / 10).toFloat()
                ring(grey, PathEffect.dashPathEffect(floatArrayOf(step * 0.46f, step * 0.54f)))
            }
            TaskStatus.TODO -> ring(grey)
            TaskStatus.UP_NEXT -> { ring(grey); drawCircle(grey, 2.1f * u) }
            TaskStatus.DOING -> drawArc(
                accent, 0f, 270f, useCenter = false, topLeft = Offset(center.x - r, center.y - r), size = Size(2 * r, 2 * r),
                style = Stroke(1.9f * u, cap = StrokeCap.Round),
            )
            TaskStatus.WAITING -> {
                ring(accent)
                line(accent, 5.6f, 5f, 5.6f, 9f, 1.4f)
                line(accent, 8.4f, 5f, 8.4f, 9f, 1.4f)
            }
            TaskStatus.DONE -> {
                drawCircle(done, 6.4f * u)
                line(Color.White, 4.3f, 7.2f, 6.2f, 9.1f)
                line(Color.White, 6.2f, 9.1f, 9.8f, 5.1f)
            }
            TaskStatus.DROPPED -> {
                drawCircle(Color(0xFF666666), 6.4f * u)
                line(Color.White, 4.7f, 7f, 9.3f, 7f)
            }
        }
    }
}

/**
 * Turned as a layer, so a frame neither recomposes nor redraws anything. The
 * angle comes from the frame's own time, so every ring on screen is in step.
 */
@Composable
private fun Modifier.turning(): Modifier {
    val angle = remember { mutableFloatStateOf(0f) }
    LaunchedEffect(Unit) { while (true) withInfiniteAnimationFrameMillis { angle.floatValue = it % TURN_MS * 360f / TURN_MS } }
    return graphicsLayer { rotationZ = angle.floatValue }
}

/** Needs you, beside a task's status and never in place of it: dark on amber in both looks. */
@Composable
fun NeedsYouBadge(modifier: Modifier = Modifier) {
    val ink = Color(0xFF1F1F1F)
    Row(
        modifier.background(LocalSignals.current.needsYou, RoundedCornerShape(5.dp)).padding(horizontal = 7.dp, vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Icon(Line.Hand, null, Modifier.size(12.dp), tint = ink)
        Text("Needs you", style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, color = ink, maxLines = 1, softWrap = false)
    }
}

/**
 * The statuses under their three groups, for a menu. Picking the one the task
 * has counts too: it says a task an agent finished isn't.
 */
@Composable
fun StatusItems(task: PhoneTask, store: TasksStore, close: () -> Unit) {
    for (group in TaskStatusGroup.entries) {
        if (group.ordinal > 0) HorizontalDivider(Modifier.padding(vertical = 4.dp), color = MaterialTheme.colorScheme.outlineVariant)
        Text(
            group.title, Modifier.padding(start = 12.dp, end = 12.dp, top = 6.dp, bottom = 2.dp).semantics { heading() },
            style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        for (status in group.statuses) StatusItem(status, status.isCurrent(task)) { close(); store.pick(task, status) }
    }
}

@Composable
fun StatusItem(status: TaskStatus, picked: Boolean, onClick: () -> Unit) =
    PickItem(status.title, picked, leading = { TaskStatusMark(status, 18.dp, turns = false) }, onClick = onClick)
