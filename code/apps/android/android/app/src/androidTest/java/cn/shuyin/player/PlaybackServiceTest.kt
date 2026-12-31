@file:Suppress("DEPRECATION")

package cn.shuyin.player

import android.content.Intent
import android.os.PowerManager
import android.os.SystemClock
import android.test.InstrumentationTestCase
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.concurrent.thread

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

    fun testCachedEndBridgesNetworkWaitAndPauseReleasesIt() {
        send(PlaybackService.ACT_PLAY_FILE, index = 31)
        awaitState("cached playback") { it.optBoolean("playing") && it.optInt("index") == 31 }
        val service = checkNotNull(PlaybackService.instance)
        val lock = PlaybackService::class.java.getDeclaredField("cpuLock").apply { isAccessible = true }
        fun held() = (lock.get(service) as? PowerManager.WakeLock)?.isHeld == true
        assertFalse(held())
        awaitState("empty prefetch") { it.optString("endReason") == "natural" }
        assertTrue(held())
        service.onPendingTarget(4L, true)
        instrumentation.waitForIdleSync()
        assertTrue(held())
        send(PlaybackService.ACT_PAUSE)
        awaitState("cancel transition") { !it.has("endReason") && !it.optBoolean("want") }
        assertFalse(held())
        send(PlaybackService.ACT_PLAY_FILE, index = 32, autoplay = false)
        awaitState("paused replacement") { it.optInt("index") == 32 && !it.optBoolean("playing") }
        assertFalse(held())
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

    fun testSameIndexFromAnotherSourceDiscardsOldQueue() {
        send(PlaybackService.ACT_PLAY_FILE, index = 7)
        awaitState("start") { it.optInt("index") == 7 && it.optBoolean("playing") }
        val stale = JSONArray()
            .put(JSONObject().put("index", 4).put("path", wav.absolutePath + ".old"))
            .put(JSONObject().put("index", 1).put("path", wav.absolutePath))
        checkNotNull(PlaybackService.instance).setPrefetch(stale, 7)
        send(PlaybackService.ACT_PLAY_FILE, index = 4)
        awaitState("switch") { it.optInt("index") == 4 && it.optBoolean("playing") }
        awaitState("natural end") { it.optString("endReason") == "natural" }
        val state = PlaybackService.snapshot
        assertEquals(4, state.getInt("index"))
        assertEquals(0, state.getInt("pf"))
        assertFalse(state.getBoolean("playing"))
    }

    fun testShuffleAfterManualSkipUsesStreamThenFile() {
        // 只在模拟器回环地址提供临时静音 WAV，验证 ExoPlayer 的实际输入。
        val server = ServerSocket(0, 2, InetAddress.getByName("127.0.0.1"))
        val url = "http://127.0.0.1:${server.localPort}/track.wav"
        val responder = thread(isDaemon = true) {
            try {
                while (!server.isClosed) server.accept().use { socket ->
                    socket.soTimeout = 3000
                    val request = socket.getInputStream().bufferedReader()
                    while (!request.readLine().isNullOrEmpty()) { /* 读完请求头 */ }
                    val out = socket.getOutputStream()
                    out.write(("HTTP/1.1 200 OK\r\nContent-Type: audio/wav\r\n" +
                        "Content-Length: ${wav.length()}\r\nConnection: close\r\n\r\n").toByteArray())
                    wav.inputStream().use { it.copyTo(out) }
                }
            } catch (e: SocketException) {
                if (!server.isClosed) throw e
            }
        }
        try {
            send(PlaybackService.ACT_PLAY_FILE, index = 7)
            awaitState("start") { it.optInt("index") == 7 && it.optBoolean("playing") }
            val items = JSONArray()
                .put(JSONObject().put("index", 4).put("path", wav.absolutePath))
                .put(JSONObject().put("index", 1).put("url", url))
                .put(JSONObject().put("index", 6).put("path", wav.absolutePath))
            checkNotNull(PlaybackService.instance).setPrefetch(items, 7)
            send(PlaybackService.ACT_PLAY_FILE, index = 4)
            awaitState("manual") { it.optInt("index") == 4 && it.optBoolean("playing") }
            awaitState("stream") { it.optInt("index") == 1 && it.optBoolean("playing") }
            assertEquals(url, PlaybackService.snapshot.getString("track_url"))
            assertTrue(PlaybackService.snapshot.isNull("track_path"))
            assertEquals(1, PlaybackService.snapshot.getInt("auto"))
            awaitState("file") { it.optInt("index") == 6 && it.optBoolean("playing") }
            assertTrue(PlaybackService.snapshot.isNull("track_url"))
            assertEquals(wav.absolutePath, PlaybackService.snapshot.getString("track_path"))
            assertEquals(0, PlaybackService.snapshot.getInt("pf"))
        } finally {
            server.close()
            responder.join(3500)
        }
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
