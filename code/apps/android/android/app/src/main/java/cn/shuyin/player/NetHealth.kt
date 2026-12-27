package cn.shuyin.player

import android.os.SystemClock

/**
 * 进程级「网络是不是被系统掐了」的判断。
 *
 * ## 为什么需要它（2026-12-27 华为日志）
 *
 * 手机熄屏、应用退到后台放了一阵之后，系统（Doze / 厂商省电冻结）会把本进程的
 * **网络整个掐掉**：DNS 0~4ms 就返回 `No address associated with hostname`，直连 IP
 * 也是 2~3ms 就 `Failed to connect`——不是网慢，是根本不让出网。
 *
 * 这个状态下：
 *   · 前端取链请求全部瞬间失败，`loadfail` 后判歌坏、跳下一首；
 *   · ExoPlayer 的 prepare 既不 READY 也不报错，25 秒后被看门狗当成「播放器卡死」
 *     收尸（`prep timeout` → `播放器无响应，已自动重新加载`）→ 前端 salvage 再取链
 *     → 又是瞬间失败 → 跳歌。用户看到的就是「后台放久了歌曲加载不出来，把应用
 *     打开立马又能加载出来」。
 *
 * 所以「瞬间失败」这件事必须被单独认出来：它说明**不是歌的问题，也不是播放器
 * 卡死，是网被系统挂起了**。认出之后看门狗就不收尸、前端也不跳歌，等网回来接着放。
 *
 * 判据故意保守：只有**同一小段时间里连续多次**（≥[MIN_FAST_FAILS] 次）几乎零耗时
 * 的解析/连接失败才算数，单个域名被墙 / 单个接口抽风不会误判。
 */
object NetHealth {

    /** 连续多少次「瞬间失败」才认定是被系统挂起 */
    private const val MIN_FAST_FAILS = 3
    /** 这些失败要落在多长的窗口里才算同一波 */
    private const val WINDOW_MS = 4_000L
    /** 一次失败耗时不超过它，才算「瞬间」（正常 DNS / 建连再快也是几十毫秒起） */
    private const val FAST_FAIL_MS = 40L

    /** 最近一次请求成功（拿到 HTTP 响应）的时刻 */
    @Volatile
    private var lastOkAt = 0L
    /** 最近一次认定「网络被挂起」的时刻 */
    @Volatile
    private var blockedAt = 0L
    @Volatile
    private var fastFails = 0
    @Volatile
    private var windowStart = 0L
    /** 最近一次被挂起时抓到的原始报错（只给日志看） */
    @Volatile
    var lastWhy: String = ""
        private set

    /** 任何一次请求拿到响应（哪怕 4xx/5xx）都说明网络是通的 */
    fun noteOk() {
        lastOkAt = SystemClock.elapsedRealtime()
        fastFails = 0
    }

    /**
     * 记一次失败。只有「瞬间失败 + 报错长相是解析/建连失败」才计数。
     *
     * @param ms 这次请求从发出到抛错的耗时（毫秒）
     * @param msg 异常 message（`Unable to resolve host …` / `Failed to connect to …`）
     */
    fun noteFail(ms: Long, msg: String?) {
        if (ms > FAST_FAIL_MS) return
        val m = msg ?: ""
        val instant = m.isEmpty() ||
            Regex("resolve host|No address associated|Failed to connect|unreachable|ENETUNREACH|UnknownHost", RegexOption.IGNORE_CASE)
                .containsMatchIn(m)
        if (!instant) return
        val now = SystemClock.elapsedRealtime()
        if (now - windowStart > WINDOW_MS) {
            windowStart = now
            fastFails = 0
        }
        fastFails += 1
        if (fastFails >= MIN_FAST_FAILS) {
            blockedAt = now
            lastWhy = m.take(120)
        }
    }

    /**
     * 网络现在是不是「被系统挂起」。
     *
     * 判据：最近一波瞬间失败之后还没有任何一次成功。只要来一次成功的请求
     * （网回来了、用户打开了应用），就立刻不再算挂起。
     */
    fun suspended(): Boolean = blockedAt > 0L && blockedAt >= lastOkAt

    /** 探测确认网络已恢复时调用：把挂起状态清掉（不一定有走 Bridge 的请求） */
    fun markOk() = noteOk()
}
