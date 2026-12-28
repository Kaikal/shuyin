@file:Suppress("DEPRECATION")

package cn.shuyin.player

import android.content.Intent
import android.os.SystemClock
import android.test.InstrumentationTestCase
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** 让真实的服务和 ExoPlayer 在没有 WebView 的情况下接歌，使用临时静音 PCM。 */
class PlaybackServiceTest : InstrumentationTestCase() {
    private lateinit var wav: File

    override fun setUp() {
        super.setUp()
        wav = File.createTempFile("queue", ".wav", instrumentation.targetContext.cacheDir)
        val bytes = 8000 * 2 * 3
        val buffer = ByteBuffer.allocate(44 + bytes).order(ByteOrder.LITTLE_ENDIAN)
        buffer.put("RIFF".toByteArray()).putInt(bytes + 36).put("WAVEfmt ".toByteArray())
            .putInt(16).putShort(1).putShort(1).putInt(8000).putInt(16000)
            .putShort(2).putShort(16).put("data".toByteArray()).putInt(bytes)
        wav.writeBytes(buffer.array())
    }

    private fun send(action: String, index: Int = 0, autoplay: Boolean = true) {
        val context = instrumentation.targetContext
        context.startService(Intent(context, PlaybackService::class.java).setAction(action)
            .putExtra("index", index).putExtra("path", wav.absolutePath).putExtra("autoplay", autoplay))
    }

    private fun awaitState(label: String, ready: (JSONObject) -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 12_000
        while (SystemClock.elapsedRealtime() < deadline) {
            if (ready(PlaybackService.snapshot)) return
            SystemClock.sleep(50)
        }
        val s = PlaybackService.snapshot
        fail("timeout $label index=${s.optInt("index")} playing=${s.optBoolean("playing")} pos=${s.optDouble("position")}")
    }

    fun testPausedSwitchDoesNotAdvanceOldQueue() {
        send(PlaybackService.ACT_PLAY_FILE)
        awaitState("start") { it.optBoolean("playing") }
        val service = checkNotNull(PlaybackService.instance)
        val stale = JSONArray().put(JSONObject().put("index", 1).put("path", wav.absolutePath))
        service.setPrefetch(stale, 0)
        send(PlaybackService.ACT_PAUSE)
        send(PlaybackService.ACT_PLAY_FILE, index = 8, autoplay = false)
        awaitState("switch") { it.optInt("index") == 8 && !it.optBoolean("want") }
        SystemClock.sleep(3500)
        assertFalse(PlaybackService.snapshot.getBoolean("playing"))
        assertEquals(8, PlaybackService.snapshot.getInt("index"))
        send(PlaybackService.ACT_RESUME)
        awaitState("resume new") { it.optBoolean("playing") && it.optInt("index") == 8 }
        awaitState("natural end") { it.optString("endReason") == "natural" }
        assertEquals(8, PlaybackService.snapshot.getInt("index"))
    }

    fun testResumeAndAdvanceThenStopAtTrackEnd() {
        send(PlaybackService.ACT_PLAY_FILE)
        awaitState("start") { it.optBoolean("playing") && it.optDouble("position") > 0.1 }
        val items = JSONArray()
        for (i in 1..4) items.put(JSONObject().put("index", i).put("path", wav.absolutePath))
        val service = checkNotNull(PlaybackService.instance)
        service.setPrefetch(items, 0)
        send(PlaybackService.ACT_PAUSE)
        awaitState("pause") { !it.optBoolean("playing") && !it.optBoolean("want") }
        SystemClock.sleep(3500)
        assertEquals(0, PlaybackService.snapshot.getInt("index"))
        assertFalse(PlaybackService.snapshot.getBoolean("playing"))
        send(PlaybackService.ACT_RESUME)
        awaitState("resume") { it.getInt("index") == 0 && it.optBoolean("playing") }
        for (i in 1..3) {
            awaitState("advance $i") { it.getInt("index") == i && it.optBoolean("playing") }
            if (i == 1) {
                // 第一首已消费，迟到的补表不能把旧队头放回来。
                items.put(JSONObject().put("index", 5).put("path", wav.absolutePath))
                service.setPrefetch(items, 0, 4)
            }
        }
        SleepTimer.setEndOfTrack()
        awaitState("sleep") { it.optString("endReason") == "sleep" }
        val deadline = SystemClock.elapsedRealtime() + 30_000
        while (SystemClock.elapsedRealtime() < deadline) {
            val state = PlaybackService.snapshot
            assertEquals(3, state.getInt("index"))
            assertFalse(state.getBoolean("playing"))
            assertFalse(state.getBoolean("want"))
            assertFalse(state.getBoolean("ended"))
            SystemClock.sleep(200)
        }
    }

    override fun tearDown() {
        SleepTimer.clear()
        instrumentation.targetContext.stopService(Intent(instrumentation.targetContext, PlaybackService::class.java))
        wav.delete()
        super.tearDown()
    }
}
