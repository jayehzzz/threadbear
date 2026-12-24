package com.mikerosoft.threadbear.android.ui

import android.text.format.DateFormat
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mikerosoft.threadbear.kit.NoteTime
import com.mikerosoft.threadbear.kit.PhoneMessage
import com.mikerosoft.threadbear.kit.WokenBy
import java.time.Instant

/**
 * The email or message that woke a thread, as whoever sent it wrote it:
 * their initials with the app's mark on the corner, their words in a bubble
 * on the left, and its link under it. The Mac's rows/person_wait.rs (Mike's
 * pick A, 22 Dec 2026). "Not it, keep waiting" is only on the Mac
 * (runner/src/parity.ts). [unread]: its agent (Codex) only starts on it once
 * Mike writes.
 */
@Composable
fun WokenByRow(m: PhoneMessage, unread: Boolean) {
    val by = remember(m) { WokenBy.of(m.reply) } ?: return
    val colors = MaterialTheme.colorScheme
    val open = LocalThreadLink.current
    val clock24 = DateFormat.is24HourFormat(LocalContext.current)
    Row(Modifier.fillMaxWidth().padding(end = 24.dp), verticalAlignment = Alignment.Top) {
        Box(Modifier.size(32.dp).clearAndSetSemantics {}) {
            // hsl(hue, 48%, 46%), as on the Mac.
            Box(Modifier.size(32.dp).clip(CircleShape).background(Color.hsl(by.hue.toFloat(), 0.48f, 0.46f)), contentAlignment = Alignment.Center) {
                Text(by.initials, color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
            }
            Box(
                Modifier.align(Alignment.BottomEnd).offset(4.dp, 4.dp).size(16.dp).clip(CircleShape).background(colors.background),
                contentAlignment = Alignment.Center,
            ) {
                Icon(if (by.app == null) Line.Mail else if (by.app.equals("slack", ignoreCase = true)) Line.Hash else Line.Message,
                    null, Modifier.size(10.dp), tint = colors.onSurfaceVariant)
            }
        }
        Spacer(Modifier.width(10.dp))
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Column(
                Modifier.clip(RoundedCornerShape(16.dp)).background(colors.surfaceContainerHigh).padding(horizontal = 12.dp, vertical = 9.dp),
                verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(by.from, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.labelLarge, color = colors.onSurface)
                    Text(NoteTime.label(m.reply?.sentAt ?: m.at, Instant.now(), clock24 = clock24), style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
                }
                // Plain text: a stranger's words are never Markdown.
                SelectionContainer {
                    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        by.subject?.let { Text(it, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.SemiBold) }
                        by.text?.let { Text(it, style = MaterialTheme.typography.bodyLarge) }
                        if (by.subject == null && by.text == null) Text(WokenBy.NO_WORDS, style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant)
                    }
                }
            }
            by.link?.let { link -> TextLink(link.label) { open(link.url, null) } }
            if (unread) Text("Its agent reads this when you write.", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        }
    }
}
