package com.mikerosoft.threadbear.kit

import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class RichImagesTest {
    @Test fun noUncheckedDataImageCanReachTheBrowser() {
        fun uri(n: Int) = "data:image/png;base64," + Base64.getEncoder().encodeToString(byteArrayOf(n.toByte()))
        val source = (1..8).joinToString("") { "<img src='${uri(it)}'>" }
        val calls = mutableListOf<Int>()
        val result = RichImages.prepare(source) { bytes -> calls.add(bytes[0].toInt()); bytes.takeIf { it[0].toInt() != 1 } }
        assertEquals(3, result.files.size)
        assertEquals(listOf(1, 2, 3, 4), calls)
        assertTrue(!result.source.contains("data:image"))
        assertTrue(result.source.contains("tbrich://missing"))
        val duplicate = RichImages.prepare("<img src='${uri(1)}'><img src='${uri(1)}'>") { it }
        assertEquals(1, duplicate.files.size)
        assertEquals(2, "tbrich://image0".toRegex().findAll(duplicate.source).count())
    }
}

class RichImageStoreTest {
    @Test fun aliasesAndRepeatedLoadsCannotMultiplyDecodedImages() {
        val store = RichImageStore(mapOf("image0" to byteArrayOf(1)))
        for (alias in listOf("tbrich://image0/?n=1", "tbrich://image0/path", "tbrich://image0/#fragment", "tbrich://image0")) assertEquals(null, store.take(alias))
        assertTrue(store.take("tbrich://image0/") != null)
        assertEquals(null, store.take("tbrich://image0/"))
    }
}
