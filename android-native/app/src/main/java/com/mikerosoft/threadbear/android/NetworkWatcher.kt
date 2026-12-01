package com.mikerosoft.threadbear.android

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network

/**
 * Watches the device's default network and notifies the app when connectivity
 * returns or switches networks (for example Wi-Fi to cellular), since the
 * Convex FFI WebSocket can stay silently wedged across handoffs.
 */
class NetworkWatcher(context: Context, private val onChange: () -> Unit) {
    private val manager = context.getSystemService(ConnectivityManager::class.java)
    private var initialized = false
    private var activeHandle: Long? = null
    private var registered = false

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            val handle = network.networkHandle
            val changed = synchronized(this@NetworkWatcher) {
                if (!initialized) {
                    initialized = true
                    activeHandle = handle
                    false
                } else if (activeHandle != handle) {
                    activeHandle = handle
                    true
                } else {
                    false
                }
            }
            if (changed) onChange()
        }

        override fun onLost(network: Network) {
            val handle = network.networkHandle
            synchronized(this@NetworkWatcher) {
                initialized = true
                if (activeHandle == handle) activeHandle = null
            }
        }
    }

    fun start() {
        val cm = manager ?: return
        if (registered) return
        runCatching {
            // Seed from the current active network so starting offline (activeHandle == null)
            // immediately fires onChange() when connectivity arrives, while starting online
            // ignores the matching initial onAvailable callback.
            synchronized(this) {
                activeHandle = cm.activeNetwork?.networkHandle
                initialized = true
            }
            cm.registerDefaultNetworkCallback(callback)
            registered = true
        }
    }

    fun stop() {
        val cm = manager ?: return
        if (!registered) return
        registered = false
        synchronized(this) {
            initialized = false
            activeHandle = null
        }
        runCatching { cm.unregisterNetworkCallback(callback) }
    }
}
