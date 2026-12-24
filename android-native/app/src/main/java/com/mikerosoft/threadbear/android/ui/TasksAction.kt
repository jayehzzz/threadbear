package com.mikerosoft.threadbear.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.wrapContentSize
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.unit.dp
import com.mikerosoft.threadbear.kit.TasksButton

/**
 * The inbox bar's Tasks button. Its counts stack red, amber, blue from the
 * icon's top right corner, over the button and moving nothing, as the
 * iPhone's do (Mike's pick, 21 Dec 2026).
 */
@Composable
fun TasksAction(button: TasksButton, open: () -> Unit) {
    Box {
        IconButton(onClick = open) { Icon(Line.ListChecks, button.spoken, Modifier.size(22.dp)) }
        // Beside the button rather than in it: an IconButton clips to its circle.
        Column(
            Modifier.align(Alignment.TopStart).offset(x = 33.dp, y = 6.dp).wrapContentSize(Alignment.TopStart, unbounded = true).clearAndSetSemantics {},
            verticalArrangement = Arrangement.spacedBy((-4).dp),
        ) {
            for (pill in button.pills) CountPill(pill)
        }
    }
}

/** White on red and blue, black on amber, as the Mac's. Blue is the system blue, never the accent. */
@Composable
private fun CountPill(pill: TasksButton.Pill) {
    val fill = when (pill.color) {
        "red" -> Color(0xFFFF3B30)
        "amber" -> Color(0xFFFF9F0A)
        else -> Color(0xFF0A84FF)
    }
    // Sized in dp, so large text can't grow three of them out of the bar.
    val size = with(LocalDensity.current) { 10.dp.toSp() }
    val line = with(LocalDensity.current) { 12.dp.toSp() }
    Box(
        Modifier.background(fill, CircleShape).padding(horizontal = 4.dp).defaultMinSize(minWidth = 7.dp, minHeight = 15.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            pill.label,
            color = if (pill.color == "amber") Color.Black else Color.White,
            maxLines = 1,
            style = TextStyle(
                fontSize = size, lineHeight = line, fontWeight = FontWeight.SemiBold, fontFeatureSettings = "tnum",
                lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None),
            ),
        )
    }
}
