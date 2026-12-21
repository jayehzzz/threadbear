package com.mikerosoft.threadbear.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mikerosoft.threadbear.kit.PhoneCouncil

/**
 * A running council's stage bar at the bottom of its thread (the kit's
 * PhoneCouncil, as the iPhone's CouncilBarView): the stage it's at, a line
 * per model, the minutes so far, and Finish now and Stop, which send
 * `/council finish` and `/council stop` as typing them would. A press shows
 * at once and takes no more taps until the row shows it took.
 */
@Composable
fun CouncilBar(council: PhoneCouncil, send: (PhoneCouncil.Press, failed: () -> Unit) -> Unit) {
    val signals = LocalSignals.current
    val colors = MaterialTheme.colorScheme
    var pressed by remember { mutableStateOf<Pair<PhoneCouncil.Press, String>?>(null) }
    val standing = pressed?.takeIf { it.second == council.startedAt && !PhoneCouncil.taken(it.first, council) }?.first
    val now = rememberNow(20_000)
    val marks = council.marks
    fun lit(mark: PhoneCouncil.Mark) = when (mark) {
        PhoneCouncil.Mark.DONE -> signals.done
        PhoneCouncil.Mark.NOW -> signals.needsYou
        PhoneCouncil.Mark.AHEAD -> Color.Transparent
    }
    Column(
        Modifier.fillMaxWidth().padding(vertical = 4.dp)
            .background(colors.surfaceVariant.copy(alpha = 0.35f), RoundedCornerShape(12.dp))
            .border(1.dp, colors.outlineVariant, RoundedCornerShape(12.dp))
            .padding(12.dp)
            .semantics { contentDescription = "Council progress" },
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            marks.forEachIndexed { i, mark ->
                if (i > 0) {
                    Box(
                        Modifier.weight(1f).widthIn(min = 6.dp).padding(horizontal = 5.dp).height(2.dp)
                            .background(if (mark == PhoneCouncil.Mark.AHEAD) colors.outlineVariant else signals.done),
                    )
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(
                        Modifier.size(10.dp).background(lit(mark), CircleShape)
                            .border(2.dp, if (mark == PhoneCouncil.Mark.AHEAD) signals.faint else lit(mark), CircleShape),
                    )
                    Spacer(Modifier.width(4.dp))
                    Text(
                        council.label(i), fontSize = 12.sp, maxLines = 1,
                        fontWeight = if (mark == PhoneCouncil.Mark.NOW) FontWeight.SemiBold else FontWeight.Normal,
                        color = when (mark) {
                            PhoneCouncil.Mark.NOW -> colors.onSurface
                            PhoneCouncil.Mark.DONE -> colors.onSurfaceVariant
                            PhoneCouncil.Mark.AHEAD -> signals.faint
                        },
                    )
                }
            }
        }
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            council.models.forEach { m ->
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.size(8.dp).background(if (m.active) signals.needsYou else if (m.out) signals.failed else signals.done, CircleShape))
                    Spacer(Modifier.width(6.dp))
                    Text(m.status, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(council.pendingWords(standing) ?: council.soFar(now), style = MaterialTheme.typography.bodySmall, color = signals.faint, modifier = Modifier.weight(1f))
            fun press(p: PhoneCouncil.Press) {
                pressed = p to council.startedAt
                send(p) { pressed = null }
            }
            if (council.canFinish || standing == PhoneCouncil.Press.FINISH) {
                OutlinedButton(
                    onClick = { press(PhoneCouncil.Press.FINISH) }, enabled = standing == null, contentPadding = PaddingValues(horizontal = 12.dp, vertical = 2.dp),
                    modifier = Modifier.height(32.dp).semantics { contentDescription = PhoneCouncil.FINISH_TIP },
                ) { Text("Finish now", fontSize = 13.sp) }
            }
            OutlinedButton(
                onClick = { press(PhoneCouncil.Press.STOP) }, enabled = standing == null, contentPadding = PaddingValues(horizontal = 12.dp, vertical = 2.dp),
                modifier = Modifier.height(32.dp).semantics { contentDescription = PhoneCouncil.STOP_TIP },
            ) { Text("Stop", fontSize = 13.sp) }
        }
    }
}
