package com.mikerosoft.threadbear.kit

/** Each browser exists only until one bounded snapshot or its deadline. Main-thread owned. */
class RichRenderBudget {
    private val active = mutableSetOf<Any>()
    val count: Int get() = active.size
    fun claim(owner: Any): Boolean = if (active.size < LIMIT && !active.contains(owner)) active.add(owner) else false
    fun release(owner: Any) { active.remove(owner) }
    companion object { const val LIMIT = 2 }
}

/** Bounded waiting and failed-content memory; UI-thread owned. */
class RichRenderQueue {
    private val slots = RichRenderBudget()
    private val waiting = mutableListOf<Pair<Any, () -> Unit>>()
    private val failures = mutableListOf<String>()
    val activeCount: Int get() = slots.count
    val waitingCount: Int get() = waiting.size
    fun request(owner: Any, key: String, begin: () -> Unit): Boolean {
        if (failures.contains(key)) return false
        if (slots.claim(owner)) { begin(); return true }
        if (waiting.size >= 8 || waiting.any { it.first === owner }) return false
        waiting.add(owner to begin)
        return true
    }
    fun release(owner: Any) {
        waiting.removeAll { it.first === owner }
        slots.release(owner)
        while (waiting.isNotEmpty() && slots.claim(waiting.first().first)) waiting.removeAt(0).second()
    }
    fun failed(key: String) {
        failures.remove(key); failures.add(key)
        if (failures.size > 64) failures.removeAt(0)
    }
}
