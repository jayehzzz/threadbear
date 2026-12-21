package com.mikerosoft.threadbear.android.ui

import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.staticCompositionLocalOf
import com.mikerosoft.threadbear.kit.NoteButton
import com.mikerosoft.threadbear.kit.NoteView
import com.mikerosoft.threadbear.kit.PhoneMessage
import com.mikerosoft.threadbear.kit.ThreadPictures

// What the open thread hands down to its rows, as the iPhone's environment
// values do (ThreadView.swift's EnvironmentValues extension).

/**
 * What a tap on a link in message `seq` does, set by the open thread.
 * Outside one, the link gate decides (a web page opens, anything else asks).
 */
val LocalThreadLink = staticCompositionLocalOf<(url: String, seq: Int?) -> Unit> { { _, _ -> } }

/** The open thread's pictures, for MarkdownText to find its images in. */
val LocalThreadPictures = compositionLocalOf { ThreadPictures() }

/** The open thread, whose reply buttons a tap presses. Null outside one. */
val LocalButtonThread = compositionLocalOf<String?> { null }

/** Opens a thread on top of this one, so Back comes back here. */
val LocalPushThread = staticCompositionLocalOf<(String) -> Unit> { {} }

/** The step a work: link lit up in its sheet, for a moment. */
val LocalLitStep = compositionLocalOf<Int?> { null }

/**
 * The seq of the message the thread opened with, once the transcript reaches
 * back to it (FoldedMessage.opening): a schedule's or another thread's
 * message there stays open where later ones fold to a line.
 */
val LocalOpeningMessage = compositionLocalOf<Int?> { null }

/**
 * A note's buttons in the open thread (NoteButton.of, with the thread as
 * this phone shows it) and what pressing one does. Null outside a thread,
 * where notes have none.
 */
class NoteActions(val buttons: (PhoneMessage, NoteView) -> List<NoteButton>, val press: (NoteButton) -> Unit)

val LocalNoteActions = compositionLocalOf<NoteActions?> { null }
