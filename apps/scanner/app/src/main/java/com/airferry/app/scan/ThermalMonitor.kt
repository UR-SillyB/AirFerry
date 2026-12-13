package com.airferry.app.scan

import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock

/** Shared sender/receiver monitor. API 29 exposes severity, API 30 adds
 * forecasts. The process-wide sample interval survives activity switches. */
internal class ThermalMonitor(context: Context, private val changed: (HeatLevel) -> Unit) {
    private val power = context.getSystemService(PowerManager::class.java)
    private val main = Handler(Looper.getMainLooper())
    private val policy = HeatPolicy()
    private var active = false
    private val listener = PowerManager.OnThermalStatusChangedListener { status ->
        if (active) report(status)
    }
    private val poll = object : Runnable {
        override fun run() {
            if (!active) return
            runCatching { power?.currentThermalStatus }.getOrNull()?.let { report(it) }
            main.postDelayed(this, 12_000)
        }
    }

    private fun report(status: Int) {
        val now = SystemClock.elapsedRealtime()
        if (Build.VERSION.SDK_INT >= 30 && now - lastPoll >= 12_000) {
            lastPoll = now
            forecast = runCatching { power?.getThermalHeadroom(10) }.getOrNull() ?: Float.NaN
        }
        val previous = policy.level
        val level = policy.update(status, forecast, now)
        if (level != previous) changed(level)
    }

    fun start() {
        if (active) return
        active = true
        runCatching { power?.addThermalStatusListener(listener) }
        changed(policy.level)
        poll.run()
    }

    fun stop() {
        if (!active) return
        active = false
        main.removeCallbacks(poll)
        runCatching { power?.removeThermalStatusListener(listener) }
    }

    companion object {
        // Accessed only on the main looper.
        private var lastPoll = -12_000L
        private var forecast = Float.NaN
    }
}
