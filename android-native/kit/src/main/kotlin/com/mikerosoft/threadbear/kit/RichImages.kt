package com.mikerosoft.threadbear.kit

import java.util.Base64

/** Only native-validated, flattened PNGs are exposed to the browser's private scheme. */
object RichImages {
    data class Resources(val source: String, val files: Map<String, ByteArray>)
    private val dataImage = Regex("data:image/[a-z0-9.+-]+;base64,[a-z0-9+/=]+", RegexOption.IGNORE_CASE)
    fun prepare(source: String, checkedPNG: (ByteArray) -> ByteArray?): Resources {
        val files = mutableMapOf<String, ByteArray>()
        val seen = mutableMapOf<String, String>()
        var total = 0
        var attempts = 0
        val rewritten = dataImage.replace(source) { match ->
            seen.getOrPut(match.value) {
                val bytes = if (attempts < 4 && !Thread.currentThread().isInterrupted && match.value.length <= 64 * 1024) runCatching { Base64.getDecoder().decode(match.value.substringAfter(',')) }.getOrNull() else null
                val png = bytes?.let { attempts++; checkedPNG(it) }
                if (png != null && png.size <= 4 * 1024 * 1024 && total + png.size <= 16 * 1024 * 1024) {
                    val key = "image${files.size}"
                    files[key] = png
                    total += png.size
                    "tbrich://$key/"
                } else "tbrich://missing"
            }
        }
        return Resources(rewritten, files)
    }
}


/** Exact one-use URLs bound the browser's decoded resource identities too. */
class RichImageStore(private val files: Map<String, ByteArray>) {
    private val served = mutableSetOf<String>()
    @Synchronized fun take(uri: String): ByteArray? {
        val name = Regex("^tbrich://(image[0-3])/$").matchEntire(uri)?.groupValues?.get(1) ?: return null
        val bytes = files[name] ?: return null
        if (!served.add(name)) return null
        return bytes
    }
}
