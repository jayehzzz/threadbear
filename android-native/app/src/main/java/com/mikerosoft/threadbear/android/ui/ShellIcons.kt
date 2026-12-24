package com.mikerosoft.threadbear.android.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.unit.dp

// More of Line's thin icons (Lucide's shapes, ISC licence), for the inbox's
// bar and Settings. Kept in their own file, as extensions on Line, so Icons.kt
// stays as other screens left it.

private fun circle(cx: Float, cy: Float, r: Float) = "M${cx - r} ${cy}a$r $r 0 1 0 ${2 * r} 0a$r $r 0 1 0 ${-2 * r} 0"

private fun icon(name: String, vararg paths: String, fill: Boolean = false): ImageVector {
    val b = ImageVector.Builder(name, 24.dp, 24.dp, 24f, 24f)
    for (d in paths) {
        b.addPath(
            pathData = addPathNodes(d),
            fill = if (fill) SolidColor(Color.Black) else null,
            stroke = SolidColor(Color.Black),
            strokeLineWidth = 1.6f,
            strokeLineCap = StrokeCap.Round,
            strokeLineJoin = StrokeJoin.Round,
        )
    }
    return b.build()
}

private val menu by lazy { icon("menu", "M4 6h16", "M4 12h16", "M4 18h16") }
private val squarePen by lazy {
    icon("squarePen", "M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7",
        "M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z")
}
private val settings by lazy {
    icon("settings",
        "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z",
        circle(12f, 12f, 3f))
}
private val mailOpen by lazy {
    icon("mailOpen", "M21.2 8.4c.5.38.8.97.8 1.6v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V10a2 2 0 0 1 .8-1.6l8-6a2 2 0 0 1 2.4 0l8 6Z",
        "m22 10-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 10")
}
private val hash by lazy { icon("hash", "M4 9h16", "M4 15h16", "M10 3 8 21", "M16 3l-2 18") }
private val grip by lazy {
    icon("grip", circle(9f, 5f, 1f), circle(9f, 12f, 1f), circle(9f, 19f, 1f), circle(15f, 5f, 1f), circle(15f, 12f, 1f), circle(15f, 19f, 1f))
}
private val bellOff by lazy {
    icon("bellOff", "M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5", "M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7",
        "M10.3 21a1.94 1.94 0 0 0 3.4 0", "m2 2 20 20")
}
private val starOff by lazy {
    icon("starOff", "M8.34 8.34 2 9.27l5 4.87L5.82 21 12 17.77 18.18 21l-.59-3.43", "M18.42 12.76 22 9.27l-6.91-1L12 2l-1.44 2.91", "m2 2 20 20")
}
private val inboxUp by lazy {
    icon("inboxUp", "M22 12h-6l-2 3h-4l-2-3H2", "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89", "M12 2v8", "m9 5 3-3 3 3")
}
private val listChecks by lazy { icon("listChecks", "m3 17 2 2 4-4", "m3 7 2 2 4-4", "M13 6h8", "M13 12h8", "M13 18h8") }

private val flag by lazy { icon("flag", "M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z", "M4 22v-7") }
private val filter by lazy { icon("filter", "M3 6h18", "M7 12h10", "M10 18h4") }
private val list by lazy { icon("list", "M8 6h13", "M8 12h13", "M8 18h13", "M3 6h.01", "M3 12h.01", "M3 18h.01") }
private val columns by lazy { icon("columns", "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z", "M9 3v18", "M15 3v18") }
private val arrowDown by lazy { icon("arrowDown", "M12 5v14", "m19 12-7 7-7-7") }
private val linkChain by lazy {
    icon("linkChain", "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71", "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71")
}

val Line.Menu: ImageVector get() = menu
val Line.SquarePen: ImageVector get() = squarePen
val Line.Settings: ImageVector get() = settings
val Line.MailOpen: ImageVector get() = mailOpen
val Line.Hash: ImageVector get() = hash
val Line.Grip: ImageVector get() = grip
val Line.BellOff: ImageVector get() = bellOff
val Line.StarOff: ImageVector get() = starOff
val Line.InboxUp: ImageVector get() = inboxUp
val Line.ListChecks: ImageVector get() = listChecks
val Line.Flag: ImageVector get() = flag
val Line.Filter: ImageVector get() = filter
val Line.List: ImageVector get() = list
val Line.Columns: ImageVector get() = columns
val Line.ArrowDown: ImageVector get() = arrowDown
val Line.LinkChain: ImageVector get() = linkChain
