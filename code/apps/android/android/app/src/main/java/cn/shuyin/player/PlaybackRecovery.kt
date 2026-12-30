package cn.shuyin.player

/** 从断点重新准备时，播放器在 READY 前也可能一直报告同一个非零位置。 */
internal class PrepareProgress {
    private var buffer = 0L
    private var position = 0L

    fun changed(bufferMs: Long, positionMs: Long): Boolean {
        val moved = bufferMs > buffer || positionMs != position
        buffer = bufferMs
        position = positionMs
        return moved
    }

    fun reset() {
        buffer = -1L
        position = -1L
    }
}

internal fun earlyEnd(position: Double, duration: Double) =
    duration > 45.0 && position >= 0.0 && position + 15.0 < duration

/** 一次网络错误一份记录。重开相同下标也不能复用旧探测结果。 */
internal class NetworkWait<T : Any>(val player: T, private val load: Int, private val index: Int) {
    fun tryResume(
        current: T?, seq: Int, at: Int, wanted: Boolean,
        focus: () -> Boolean, start: (T) -> Boolean,
    ): Boolean {
        if (!wanted || player !== current || load != seq || index != at) return false
        return focus() && start(player)
    }
}

internal data class HeadsetKey(val type: Int, val identity: String)

/** 主线程接收设备移除和 NOISY 广播，两个事件可能乱序到达。 */
internal class HeadsetReconnect {
    private class Event(val load: Int, val index: Int, val time: Long)
    private var paused: Event? = null
    private var removal: Event? = null
    private var outputs = emptyList<HeadsetKey>()

    fun pause(load: Int, index: Int, now: Long) {
        paused = Event(load, index, now)
    }

    fun removed(keys: List<HeadsetKey>, load: Int, index: Int, now: Long) {
        if (paired()) return
        removal = Event(load, index, now)
        outputs = keys
    }

    private fun paired(): Boolean {
        val p = paused ?: return false
        val r = removal ?: return false
        // 限制的是两个断开事件的时间差，不限制用户多久后才重新连接。
        return p.load == r.load && p.index == r.index && kotlin.math.abs(p.time - r.time) <= 2_000L
    }

    fun take(added: List<HeadsetKey>, load: Int, index: Int): Boolean {
        val p = paused ?: return false
        if (!paired() || p.load != load || p.index != index || added.none { it in outputs }) return false
        cancel()
        return true
    }

    fun cancel() {
        paused = null
        removal = null
        outputs = emptyList()
    }
}
