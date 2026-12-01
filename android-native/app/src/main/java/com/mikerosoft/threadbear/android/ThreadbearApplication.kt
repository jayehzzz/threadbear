package com.mikerosoft.threadbear.android

import android.app.Application
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import kotlinx.coroutines.MainScope

class ThreadbearApplication : Application() {
    lateinit var model: AppModel
        private set
    private var networkWatcher: NetworkWatcher? = null

    override fun onCreate() {
        super.onCreate()
        Push.start(this)
        model = AppModel(this, MainScope())
        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) {
                model.cameToForeground()
            }

            override fun onStop(owner: LifecycleOwner) {
                model.wentToBackground()
            }
        })
        networkWatcher = NetworkWatcher(this) { model.networkChanged() }.also { it.start() }
    }
}
