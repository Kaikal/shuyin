@file:Suppress("DEPRECATION")

package cn.shuyin.player

import android.accessibilityservice.AccessibilityServiceInfo
import android.content.Intent
import android.graphics.Rect
import android.os.SystemClock
import android.provider.Settings
import android.test.InstrumentationTestCase
import android.view.MotionEvent
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** 在授予 SYSTEM_ALERT_WINDOW 的测试模拟器上，以真实屏幕坐标向悬浮窗派发触摸。 */
class IslandTouchTest : InstrumentationTestCase() {
    private val ctx get() = instrumentation.targetContext
    private val ui get() = instrumentation.uiAutomation

    private fun await(label: String, condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 8000
        while (!condition()) {
            if (SystemClock.elapsedRealtime() > deadline) fail("timeout $label")
            SystemClock.sleep(60)
        }
    }

    private fun bounds(label: String): Rect {
        val rect = Rect()
        await(label) {
            for (window in ui.windows) {
                val root = window.root ?: continue
                if (root.packageName != ctx.packageName) continue
                val node = root.findAccessibilityNodeInfosByText(label)
                    .firstOrNull { it.contentDescription == label || it.text == label } ?: continue
                node.getBoundsInScreen(rect)
                return@await !rect.isEmpty
            }
            false
        }
        return rect
    }

    private fun touch(label: String, hold: Long = 60) {
        // 等窗口的 relayout 完成后再从无障碍树读取实际屏幕坐标。
        ui.waitForIdle(300, 3000)
        val r = bounds(label)
        val start = SystemClock.uptimeMillis()
        fun event(action: Int) {
            val e = MotionEvent.obtain(start, SystemClock.uptimeMillis(), action,
                r.exactCenterX(), r.exactCenterY(), 0)
            try { instrumentation.sendPointerSync(e) } finally { e.recycle() }
        }
        event(MotionEvent.ACTION_DOWN)
        SystemClock.sleep(hold)
        event(MotionEvent.ACTION_UP)
    }

    fun testOverlayControls() = checkOverlay()

    private fun checkOverlay() {
        assertTrue("grant SYSTEM_ALERT_WINDOW on the emulator", Settings.canDrawOverlays(ctx))
        val info = ui.serviceInfo
        info.flags = info.flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
        ui.serviceInfo = info
        val prefs = ctx.getSharedPreferences("dynamic_island", 0)
        val before = prefs.getBoolean("on", false)
        val wav = File.createTempFile("island", ".wav", ctx.cacheDir)
        val bytes = 8000 * 2 * 40
        val buf = ByteBuffer.allocate(44 + bytes).order(ByteOrder.LITTLE_ENDIAN)
        buf.put("RIFF".toByteArray()).putInt(bytes + 36).put("WAVEfmt ".toByteArray())
            .putInt(16).putShort(1).putShort(1).putInt(8000).putInt(16000)
            .putShort(2).putShort(16).put("data".toByteArray()).putInt(bytes)
        wav.writeBytes(buf.array())
        try {
            prefs.edit().putBoolean("on", true).commit()
            ctx.startService(Intent(ctx, PlaybackService::class.java).setAction(PlaybackService.ACT_PLAY_FILE)
                .putExtra("path", wav.absolutePath).putExtra("index", 0).putExtra("autoplay", true))
            await("show") { DynamicIsland.shown && PlaybackService.snapshot.optBoolean("playing") }
            instrumentation.runOnMainSync { DynamicIsland.setMeta("微风入夜", "疏音") }
            val wave = bounds("展开播放控制")
            val bar = ctx.resources.getIdentifier("status_bar_height", "dimen", "android")
            if (bar != 0) assertTrue("overlay overlaps system bar", wave.top >= ctx.resources.getDimensionPixelSize(bar))
            touch("展开播放控制")
            await("expand") { DynamicIsland.expanded }
            val previousEmit = PlaybackService.emit
            val actions = java.util.concurrent.LinkedBlockingQueue<String>()
            try {
                PlaybackService.emit = { event, payload ->
                    if (event == "hotkey://action") actions.offer(org.json.JSONObject(payload).getString("id"))
                }
                touch("上一首")
                touch("下一首")
                assertEquals(listOf("prev", "next"), actions.toList())
            } finally {
                PlaybackService.emit = previousEmit
            }
            touch("暂停")
            await("pause") { !PlaybackService.snapshot.optBoolean("playing") }
            touch("播放")
            await("resume") { PlaybackService.snapshot.optBoolean("playing") }
            touch("微风入夜")
            await("collapse") { !DynamicIsland.expanded }
            touch("微风入夜", 750)
            await("long press") { DynamicIsland.expanded }
            await("auto collapse") { !DynamicIsland.expanded }
            val monitor = instrumentation.addMonitor(MainActivity::class.java.name, null, false)
            touch("微风入夜")
            val activity = instrumentation.waitForMonitorWithTimeout(monitor, 5000)
            assertNotNull("tap should open main activity", activity)
            instrumentation.runOnMainSync { activity?.finish() }
        } finally {
            prefs.edit().putBoolean("on", before).commit()
            ctx.stopService(Intent(ctx, PlaybackService::class.java))
            wav.delete()
        }
    }
}
