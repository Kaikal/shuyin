package cn.shuyin.player

import android.content.Intent
import android.util.Base64
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * 前端 ↔ 原生 的命令桥。
 *
 * 设计要点：**命令名与返回形状照抄桌面端 Rust 的那套**（`src-tauri/src/lib.rs`）。
 * 前端 `src/lib/bridge.ts` 里的 `invoke(cmd, args)` 在安卓上原地换成这里，
 * 于是 30 个组件、9 个页面、整套在线取链逻辑一行都不用改——
 * 这是「复用桌面 UI」这条路能成立的全部秘密。
 *
 * 线程模型：WebView 的 JS 桥线程只负责转发，真正的活在固定线程池里做；
 * 结果统一回到 WebView 线程用 `evaluateJavascript` 回调，
 * 避免大列表（几千首）在主线程序列化时卡住界面。
 */
class Bridge(private val web: WebView) {

    /**
     * 命令线程池。
     *
     * 原来是 4 条。真正的瓶颈在**连点「下一首」**：每一次切歌都会并发发起
     * 「本平台各档取链 + 跨平台搜索 + 直链探活」十几二十个请求，全都排在这 4 条线程后面。
     * 前端给搜索留的超时是 5 秒，排队排过 5 秒就直接判失败，最后报出来的却是
     * 「这首歌的搜索信息已过期」——用户看到的就是「快速切歌会播放失败」。
     *
     * 抬到 12 条：这些任务几乎全是网络等待（HttpURLConnection 阻塞在 IO 上），
     * 线程本身不占 CPU，真正会并发的是几十个 socket——那是正常的。
     * 同时前端那边也加了「连点合并」（见 PlayerProvider startLoad 的 RAPID_LOAD），
     * 两边一起把请求峰值压下来。
     */
    private val pool = Executors.newFixedThreadPool(12) { r ->
        Thread(r, "shuyin-bridge").apply { isDaemon = true }
    }

    /**
     * **控制命令专用车道。**
     *
     * 用户按暂停/续播/切歌，走的是 `Bridge.call` → `dispatch` → `startService`。
     * 以前这条路和取链、搜索、直链探活、整曲下载**共用一个 12 线程池**，
     * 于是出现一个在真机上量到的现象（2026-11-15）：
     *
     *   · 已缓冲完的歌：按下 → 原生执行 = **25~50ms**
     *   · 切歌后 1s 内（取链高峰）：按下 → 原生执行 = **800~2600ms**
     *
     * 这段时间里池子被几十个阻塞的 HTTP 请求占满（每条 `resolvePlayUrl` 内部
     * 还有三条泳道，一次切歌就是十几个请求），而「整曲缓存下载」的
     * `download_track` 会**占着一条线程几十秒不放**。用户听到的就是
     * 「按了暂停，声音又唱了一两秒才停」——按钮早就乐观翻面了，命令还在排队。
     *
     * 所以给控制命令单开一条线程，并把优先级抬到最高：它永远不排队，
     * 也永远抢在网络线程前面。这几条命令本身只做「发一个 Intent」或「读一个快照」，
     * 都是微秒级，占不住线程。
     *
     * **必须是单线程（FIFO），不能开 2 条**：用户「切歌之后立刻按暂停」会连着发
     * `play_url`（autoplay=true）和 `pause` 两条命令，两条并发执行时顺序不保证——
     * 一旦 pause 先落地、`open autoplay=true` 后落地，声音就又自己响起来了，
     * 正是这轮要修的那个形状。
     */
    private val ctrl = Executors.newSingleThreadExecutor() { r ->
        Thread(r, "shuyin-ctrl").apply {
            isDaemon = true
            priority = Thread.MAX_PRIORITY
        }
    }

    /**
     * 下载专用车道，2 条。
     *
     * `download_track` 是**阻塞到整个文件传完**的（3~10MB，弱网几十秒），
     * 放在共享池里等于长期占用一条线程名额：缓存 8 首就是 8 条线程被吃掉，
     * 取链那边能用的线程瞬间少一半。分开之后两条路互不影响。
     */
    private val dlExec = Executors.newFixedThreadPool(2) { r ->
        Thread(r, "shuyin-dl").apply { isDaemon = true }
    }

    /**
     * **网络车道**：`net_request` / `probe_audio_url` 专用。
     *
     * 2026-12-04 真机现场（华为 ALN-AL00）：播放中 `app_version` 要等 **3.7 秒**、
     * 空闲时 23ms；`net_request` 到同一台 QQ 接口空闲时 155ms、播放中 4~6s。
     * 也就是说「歌加载不出来」和「设置里点什么都要等半天」是**同一件事**：
     * 取链/预取那几十个请求把 12 条共享线程全占了，队尾排到 5 秒预算之外，
     * 前端判超时 → 提示「网络不稳」→ 再重试 → 队更长。
     *
     * 拆成独立车道之后：
     *   · 设置、导入、扫描这些**人点一下就该动**的命令回到空池，立刻执行；
     *   · 网络请求有自己的 24 条（全是 IO 等待，不占 CPU），预取 6 首也塞不满。
     *
     * 队列**有界**：宁可让排在末尾的那条快速失败（前端本来就有重试与兜底），
     * 也不要把队列堆成几十秒——排队超时比拒绝更糟，因为它把「网慢」伪装成
     * 「音源没有了」，用户无从判断。
     */
    private val netExec = java.util.concurrent.ThreadPoolExecutor(
        24, 24, 30, java.util.concurrent.TimeUnit.SECONDS,
        java.util.concurrent.ArrayBlockingQueue(256),
        { r -> Thread(r, "shuyin-net").apply { isDaemon = true } },
        java.util.concurrent.ThreadPoolExecutor.AbortPolicy(),
    )

    /**
     * **交互车道**：拉起系统选择器 / 登录窗这类「等人操作」的命令。
     *
     * 这类命令的模型是「挂起线程等回调」：选目录/选歌单最长等 600 秒，
     * 平台登录等 31 分钟（见 dispatch 里各自的 `latch.await`）。
     * 它们原来跑在共享池里——用户点两三次「更改下载路径」，池里就有两三根线程
     * 各睡十分钟，再叠上取链请求，整个 App 就「点什么都没反应」了。
     *
     * 所以单独一条可扩展车道：**阻塞多久都不影响别人**。
     * 用 [uiBusy] 保证同一时刻只有一个选择器（Android 的 ActivityResult
     * 只认最后一次请求，同时开两个必然有一个永远等不到回调）。
     */
    private val uiExec = Executors.newCachedThreadPool { r ->
        Thread(r, "shuyin-ui").apply { isDaemon = true }
    }
    private val uiBusy = java.util.concurrent.atomic.AtomicBoolean(false)

    /** 网络请求计数（每 32 条记一次队列深度，见 [call]） */
    private val netSeq = java.util.concurrent.atomic.AtomicInteger(0)

    /** 交互命令的统一入口：同一时刻只放一个进去，剩下的立刻告诉用户 */
    private fun uiLane(block: () -> Any?): Any? {
        if (!uiBusy.compareAndSet(false, true)) {
            throw IllegalStateException("已经有一个选择窗口打开着，请先完成或返回")
        }
        try {
            return block()
        } finally {
            uiBusy.set(false)
        }
    }

    /**
     * 走 [ctrl] 的命令：都是「用户按了一下，必须立刻生效」的。
     *
     * 判据不是命令大小，而是**延时的可见性**：暂停慢 1 秒用户就听出来了，
     * 而一次搜索慢 1 秒只是「加载久一点」。
     */
    private val CONTROL = setOf(
        "pause", "resume", "stop", "seek", "set_volume",
        "play_file", "play_url", "player_state", "spectrum", "set_pending_target", "clear_pending_target",
    )

    /** 下载进度表：dest → [已写, 总量] */
    private val dl = ConcurrentHashMap<String, LongArray>()

    /**
     * 走 [netExec] 的命令：**只有出网**。
     *
     * 判据是「会阻塞在 socket 上」——这些才是把共享池占满的元凶。
     */
    private val NETWORK = setOf("net_request", "probe_audio_url")

    /**
     * 走 [uiExec] 的命令：会**等人操作**（系统选择器 / 登录窗 / 分享面板）。
     *
     * 共同特征：`latch.await` 少则几秒、多则 31 分钟，绝不能和取链、扫描抢线程。
     */
    private val INTERACTIVE = setOf(
        "import_source_files", "download_pick_dir", "pick_playlist_file", "platform_login",
    )

    init {
        PlaybackService.emit = { name, json -> emit(name, json) }
        /*
         * 音量保护的真值要在 WebView 起来之前就恢复。
         *
         * 只靠前端挂载时下发的话，冷启动那几秒（尤其是「启动接着上次播放」自动起播）
         * 会按默认值走一遍——用户明明关掉了保护，第一首却还是淡入的。
         */
        try {
            AudioEngine.guard = web.context
                .getSharedPreferences("player", android.content.Context.MODE_PRIVATE)
                .getBoolean("audio_guard", true)
        } catch (_: Throwable) { /* 读不到就按默认开 */ }
    }

    /* ---------------- 与 JS 的协议 ---------------- */

    @JavascriptInterface
    fun appInfo(): String = JSONObject().apply {
        put("platform", "android")
        put("car", Sy.isCar)
        put("sdk", android.os.Build.VERSION.SDK_INT)
        /* MODEL 常常只有代号（M2012K11AC），配上 MANUFACTURER 才看得出是哪家哪款 */
        put("device", android.os.Build.MODEL)
        put("brand", android.os.Build.MANUFACTURER)
        put("downloads", Sy.downloads.absolutePath)
    }.toString()

    /**
     * 异步调用。`id` 由前端生成，完成后回调 `window.__syNative(id, ok, base64(json))`。
     * 用 base64 传 payload：曲目列表里全是中文与引号，直接拼进 JS 字符串会碎。
     */
    @JavascriptInterface
    fun call(id: String, cmd: String, argsJson: String) {
        val args = try {
            if (argsJson.isBlank()) JSONObject() else JSONObject(argsJson)
        } catch (_: Exception) {
            JSONObject()
        }
        /*
         * 分车道：控制 / 网络 / 交互（等人操作）/ 下载 / 其余（扫描等）。
         * 见各车道的注释——「暂停要等几秒」「设置里点半天才弹框」都是混道造成的。
         */
        val lane = when {
            cmd in CONTROL -> ctrl
            cmd in NETWORK -> netExec
            cmd in INTERACTIVE -> uiExec
            cmd == "download_track" -> dlExec
            else -> pool
        }
        /*
         * 观测：网络车道排队深度。
         *
         * 这一轮排查最贵的一课是「没有数据」——真机上只看到「网络不稳」，
         * 分不清是网慢、音源挂了还是自己把线程池挤爆了。记下来以后一眼能判：
         * 队列深 = 自己堵自己（扩容/降预取）；队列空但请求慢 = 真网络问题。
         * 每 32 条记一次，别把日志刷满。
         */
        if (cmd in NETWORK && netSeq.incrementAndGet() % 32 == 0) {
            LockScreen.trace("net q=${netExec.queue.size} active=${netExec.activeCount} done=${netSeq.get()}")
        }
        val queuedAt = android.os.SystemClock.elapsedRealtime()
        try {
            lane.execute {
                try {
                    if (cmd in NETWORK) {
                        val budget = if (cmd == "probe_audio_url") 4000
                            else args.optJSONObject("req")?.optInt("timeout", 10000) ?: 10000
                        if (android.os.SystemClock.elapsedRealtime() - queuedAt >= budget.coerceIn(1000, 10000)) {
                            throw IllegalStateException("网络队列超时")
                        }
                    }
                    /* 交互命令加一把「同时只许一个」的锁：系统只认最后一次 ActivityResult */
                    val out = if (cmd in INTERACTIVE) uiLane { dispatch(cmd, args) } else dispatch(cmd, args)
                    reply(id, true, encode(out))
                } catch (e: Throwable) {
                    // 错误也要按 JSON 编码：前端会把它 JSON.parse 出来当提示文案
                    reply(id, false, JSONObject.quote(e.message ?: e.toString()))
                }
            }
        } catch (_: java.util.concurrent.RejectedExecutionException) {
            /*
             * 网络车道队列满（256 条在排队）。**立刻失败**，别排——
             * 排队只会在 5 秒预算之外变成一个假的「取不到音源」。
             * 前端收到这句会走它自己的重试/兜底，比烂在队列里强。
             */
            reply(id, false, JSONObject.quote("网络请求太密集，稍后重试"))
        }
    }

    /**
     * 日志里只写域名。
     *
     * 音源直链和平台接口的 URL 里带签名、token、cookie 片段，写进日志既长又敏感；
     * 排障真正需要知道的只是「哪一家慢/哪一家 403」。
     */
    private fun hostOf(url: String): String =
        url.substringAfter("://", url).substringBefore('/').take(48)

    private fun reply(id: String, ok: Boolean, payload: String) {        val b64 = Base64.encodeToString(payload.toByteArray(Charsets.UTF_8), Base64.NO_WRAP)
        web.post {
            val js = "window.__syNative&&window.__syNative('$id',$ok,'$b64')"
            try { web.evaluateJavascript(js, null) } catch (_: Exception) {}
        }
    }

    /**
     * 把命令结果编码成**合法 JSON 文本**再回给 JS。
     *
     * 这里必须区分类型：JSONObject / JSONArray / 数字 / 布尔 的 toString() 本身就是
     * 合法 JSON，但**裸字符串不是**——`sources_default_dir` 回的是个路径，
     * 直接 toString() 得到 `/data/user/0/.../sources`，前端 JSON.parse 一抛，
     * 整条命令就变成 null：音源目录显示「—」、缓存永远不命中、
     * 导入音源拿不到名字。这些症状看着毫不相干，根因是同一行。
     */
    private fun encode(v: Any?): String = when (v) {
        null -> "null"
        is String -> JSONObject.quote(v)
        is JSONObject, is JSONArray -> v.toString()
        else -> v.toString()
    }

    /** 原生主动推事件（播放状态、媒体键） */
    fun emit(name: String, json: String) {
        val b64 = Base64.encodeToString(json.toByteArray(Charsets.UTF_8), Base64.NO_WRAP)
        web.post {
            val js = "window.__syNativeEvent&&window.__syNativeEvent('$name','$b64')"
            try { web.evaluateJavascript(js, null) } catch (_: Exception) {}
        }
    }

    /* ---------------- 命令分发 ---------------- */

    private fun dispatch(cmd: String, a: JSONObject): Any? = when (cmd) {
        /* ---- 曲库 ---- */
        "scan_music" -> Library.scan(a.optBoolean("incremental", false))
        "get_tracks" -> JSONArray(Library.tracks())
        "get_track_count" -> Library.count()
        "get_lyrics" -> JSONObject().put("source", "none").put("text", "")
        "remove_track" -> null // 曲库就是系统媒体库，删条目没有意义（下次扫描又回来）
        "pick_music_folder" -> null

        /* ---- 播放 ---- */
        "play_file" -> {
            send(
                PlaybackService.ACT_PLAY_FILE,
                "path" to (a.optString("path")),
                "index" to a.optInt("index", -1),
                "startAt" to a.optDouble("startAt", 0.0),
                "autoplay" to a.optBoolean("autoplay", true),
                /* 用户意图代号：比当前旧的加载只准备、不出声（见 PlaybackService.intentEpoch） */
                "epoch" to a.optLong("epoch", 0L),
            )
            null
        }
        "play_url" -> {
            send(
                PlaybackService.ACT_PLAY_URL,
                "url" to (a.optString("url")),
                "index" to a.optInt("index", -1),
                "durationHint" to a.optDouble("durationHint", 0.0),
                "startAt" to a.optDouble("startAt", 0.0),
                "autoplay" to a.optBoolean("autoplay", true),
                "epoch" to a.optLong("epoch", 0L),
            )
            null
        }
        // 安卓取链在 WebView，播放器从缓存切到在线曲目时也需要短暂保活。
        "set_pending_target" -> {
            val epoch = a.optLong("epoch", 0L)
            val want = a.optBoolean("want", true)
            PlaybackService.instance?.onPendingTarget(epoch, want)
            LockScreen.trace(
                "pending set idx=${a.optInt("index", -1)} ep=${a.optLong("epoch", 0L)}" +
                    " want=$want (js-driven)",
            )
            null
        }
        "clear_pending_target" -> {
            if (a.optBoolean("resetRelay")) PlaybackService.instance?.onPendingTarget(0, false)
            LockScreen.trace("pending clear resetRelay=${a.optBoolean("resetRelay", false)}")
            null
        }
        /*
         * `why` 只是日志：排查「自己停下来了」时，光看 `src=frontend pause` 分不清
         * 是「换歌前的按住」（startLoad）、「用户点的那一下」（toggle）还是兜底里的
         * 取消。带上发起方，lock.log 里一眼能对上（2026-11-15 又绕了一轮）。
         */
        "pause" -> {
            send(
                PlaybackService.ACT_PAUSE,
                "epoch" to a.optLong("epoch", 0L),
                "why" to a.optString("why", ""),
            )
            null
        }
        "resume" -> {
            send(
                PlaybackService.ACT_RESUME,
                "epoch" to a.optLong("epoch", 0L),
                "why" to a.optString("why", ""),
            )
            null
        }
        /* 前端把关键节点写进 lock.log：两端日志同一条时间轴，才查得动时序问题 */
        "trace" -> {
            LockScreen.trace("js " + a.optString("msg", ""))
            null
        }
        /*
         * 导出诊断日志 → `Download/疏音/日志-<时间戳>/`。
         * 真值在原生：应用私有目录用户进不去，得由原生搬到公共目录。
         * 没有日志时返回空串，前端据此提示。
         */
        "logs_export" -> LockScreen.exportLogs() ?: ""
        "stop" -> { send(PlaybackService.ACT_STOP); null }
        "seek" -> { send(PlaybackService.ACT_SEEK, "secs" to a.optDouble("positionSecs", 0.0)); null }
        "set_volume" -> {
            send(PlaybackService.ACT_VOLUME, "volume" to a.optDouble("volume", 1.0).toFloat())
            null
        }
        "player_state" -> PlaybackService.snapshot
        /*
         * 定时关闭。
         *
         * **不经过 PlaybackService 的 intent**：这个定时器要在「还没开始播」时也能设
         * （用户先设 30 分钟再挑歌），而那时服务根本不存在，intent 会把它拉起来、
         * 又没有任何音源可放，通知栏先闪一张空卡片。真值放在 [SleepTimer]，
         * 服务那边每 250ms 对一次表（见 PlaybackService.checkSleep）。
         */
        "sleep_set" -> {
            if (a.optBoolean("track", false)) SleepTimer.setEndOfTrack()
            else SleepTimer.setMinutes(a.optInt("minutes", 0))
            SleepTimer.state()
        }
        "sleep_state" -> SleepTimer.state()
        /*
         * 音量保护开关（起播淡入 / 暂停淡出 / 被压低后缓慢回升）。
         * 真值在 [AudioEngine.guard]，全局静态：换歌重建播放器不受影响。
         */
        "audio_guard" -> {
            val on = a.optBoolean("on", true)
            AudioEngine.guard = on
            try {
                web.context.getSharedPreferences("player", android.content.Context.MODE_PRIVATE)
                    .edit().putBoolean("audio_guard", on).apply()
            } catch (_: Throwable) { /* 存不下也不影响本次会话 */ }
            on
        }
        /*
         * 频谱：40 段，0..1。
         *
         * 数据来自 ExoPlayer 音频处理链上旁路出来的 PCM（TapAudioProcessor），
         * **不需要任何权限**——这也是换掉 MediaPlayer 的唯一理由。
         * 没有播放器时回 40 个 0，前端画成一条平线，而不是因为空数组报错。
         */
        "spectrum" -> JSONArray().apply {
            val v = PlaybackService.instance?.spectrumSnapshot()
                ?: FloatArray(PlaybackService.BANDS)
            for (x in v) put(x.toDouble())
        }

        /*
         * 兼容垫片：这两个命令是「频谱要录音权限」时代的产物，现在没用了。
         *
         * 保留是因为前端（SpectrumSheet / android.ts）还在读它来判断要不要显示
         * 「开启录音权限」那行提示——恒回 granted 就等于「一切正常」，
         * 那行提示自然不出现。真正该删的入口是 request_audio_permission，
         * 已经删了：前端再调会走 catch，什么都不会发生。
         */
        "spectrum_permission" -> "granted"
        /** 跳本应用系统设置页（还有别的权限引导在用） */
        "open_permission_settings" -> {
            web.post { MainActivity.inst?.openAppPermissionSettings() }
            null
        }
        /*
         * 音效：五段均衡 + 前置增益 + 声道平衡，参数直接写进音频处理器
         * （`FxAudioProcessor`）。
         *
         * **不用走 PlaybackService 的 intent**：处理器是全局单例，正在放的歌
         * 下一块 PCM 就生效；没在放歌时也存着，下一首建引擎时读到。
         * 前端存了自己的副本，重启应用后挂载时会重发一次。
         */
        "set_fx" -> {
            val arr = a.optJSONArray("bands")
            val bands = FloatArray(5)
            if (arr != null) {
                for (i in 0 until minOf(5, arr.length())) {
                    bands[i] = arr.optDouble(i, 0.0).toFloat()
                }
            }
            FxAudioProcessor.set(
                bands,
                a.optDouble("pre", 0.0).toFloat(),
                a.optDouble("balance", 0.0).toFloat(),
                a.optInt("space", 0),
            )
            null
        }
        /*
         * 「下一首预告」：前端把接下来几首的直链先递过来。
         *
         * 息屏后 WebView 的任务会被系统摁住，自动下一首那条「等前端来拉」的链路
         * 就断了（放完停在两首之间，亮屏才接上）。递过来之后原生放完自己接，
         * 整段不经过 JS。返回 null 就够了，前端不等结果。
         */
        "next_prefetch" -> {
            val items = a.optJSONArray("items") ?: org.json.JSONArray()
            /* 表是从第几首算起的：曲终要靠它对起点，对不上就整表作废 */
            val base = a.optInt("base", -1)
            /*
             * 服务没起来就先存着，别丢。前端一挂载就算预告，那时常常还没播，
             * service 尚未 start——原来这里 `instance?.` 一空就整表扔掉，
             * 后面队列不再变化也就不会重发，原生手里一首都没有（播完即停）。
             */
            val svc = PlaybackService.instance
            if (svc != null) {
                svc.setPrefetch(items, base, a.optInt("previous", 0))
            } else {
                PlaybackService.pendingPrefetch = items
                PlaybackService.pendingPrefetchBase = base
            }
            null
        }
        "smtc_update" -> {
            // cover / fav 是安卓通知用的：大图修 MIUI 空白卡片，fav 让那颗心跟着亮/灭
            send(
                PlaybackService.ACT_META,
                "title" to a.optString("title"),
                "artist" to a.optString("artist"),
                "album" to a.optString("album"),
                "cover" to a.optString("cover"),
                "fav" to a.optBoolean("fav", false),
            )
            null
        }

        /* ---- 悬浮歌词（其他应用上层）---- */
        // 当前句 / 下一句 / 本句进度 / 行序奇偶：窗口没开时原生只存不发
        "float_lyric" -> {
            /* 锁屏页铺多行用的 ±3 上下文（固定 7 条，中间那条是当前句） */
            val around = ArrayList<String>(NowPlaying.AROUND_N)
            a.optJSONArray("around")?.let { arr ->
                for (i in 0 until arr.length()) around.add(arr.optString(i, ""))
            }
            FloatingLyrics.setLines(
                a.optString("cur"),
                a.optString("next"),
                a.optDouble("prog", 0.0).toFloat(),
                a.optBoolean("flip", false),
                a.optBoolean("playing", false),
                a.optString("title"),
                around,
                /* 原生有歌词时间轴时，锁屏那份镜像由自己按播放位置算（更准），
                   这里只喂悬浮窗，不再回头覆盖 */
                mirror = !NowPlaying.hasTimeline(),
            )
            /*
             * 状态栏歌词是**另一个窗**，同一条心跳顺带喂它。
             *
             * 不做判重、不查 `shown`——[StatusLyrics.setLines] 自己会在没开窗时直接返回，
             * 开窗时才 post 到主线程重绘。两个窗的开关彼此独立：只开状态栏歌词、
             * 关掉桌面歌词，这条心跳照样把字送过去。
             */
            StatusLyrics.setLines(
                a.optString("cur"),
                a.optDouble("prog", 0.0).toFloat(),
                a.optString("title"),
            )
            null
        }
        /*
         * 整首歌词的时间轴（一次性，换歌 / 歌词到达时才推）。
         *
         * `lines: [{t: 秒, x: 文本}]`，按时间升序。原生拿它 + 播放器位置自己算
         * 当前句和句内进度——锁屏页的歌词从此不再受前端提交阈值与浏览器节流影响。
         */
        "lyric_timeline" -> {
            val lines = a.optJSONArray("lines")
            if (lines == null || lines.length() == 0) {
                NowPlaying.clearTimeline()
            } else {
                val n = lines.length()
                val ts = LongArray(n)
                val xs = Array(n) { "" }
                for (i in 0 until n) {
                    val o = lines.optJSONObject(i) ?: continue
                    ts[i] = (o.optDouble("t", 0.0) * 1000).toLong()
                    xs[i] = o.optString("x", "")
                }
                NowPlaying.setTimeline(
                    ts, xs,
                    a.optString("title"),
                    a.optString("artist"),
                )
            }
            null
        }
        // 开/关（未授权时会跳系统设置页）。返回「切完之后」的开关态，
        // 前端面板照它显示——别返回 toggle 之前那份（见 FloatingLyrics.toggleState）
        "float_lyric_toggle" -> FloatingLyrics.toggleState(Sy.app)
        // 只读当前状态：面板每次打开都对一次，别拿一份可能过期的本地开关
        "float_lyric_state" -> FloatingLyrics.stateJson()

        /*
         * ---- 状态栏歌词 ----
         *
         * 与桌面歌词**各走各的命令**（用户 2026-11-22：两个独立功能，不要互相影响）。
         * 共享命令会让两边的开关串在一起：开一个另一个的开关也跟着亮。
         */
        "status_lyric_toggle" -> StatusLyrics.toggleState(Sy.app)
        "status_lyric_state" -> StatusLyrics.stateJson()
        /* 调宽度 / 水平位置 / 上下位置 / 配色：只传要改的那个字段，没传的保持原样 */
        "status_lyric_set" -> {
            val w = a.optDouble("width", -1.0)
            if (w > 0) StatusLyrics.setWidth(w.toFloat())
            /* pos 允许 0（贴左），所以判据是「有没有这个键」而不是「大于 0」 */
            if (a.has("pos")) StatusLyrics.setPos(a.optDouble("pos", 0.5).toFloat())
            /* top 同理：0 就是「顶到头」，不能按「大于 0」判 */
            if (a.has("top")) StatusLyrics.setTop(a.optDouble("top", 0.0).toFloat())
            val c = a.optInt("color", -1)
            if (c >= 0) StatusLyrics.setColor(c)
            /* 背景底板：关掉就是纯文字；颜色三档（深黑 / 纯黑 / 浅白） */
            if (a.has("bg")) StatusLyrics.setBg(a.optBoolean("bg", true))
            val bc = a.optInt("bgColor", -1)
            if (bc >= 0) StatusLyrics.setBgColor(bc)
            null
        }

        /*
         * ---- 灵动岛 ----
         *
         * 与桌面歌词 / 状态栏歌词**各走各的命令**（三个独立功能，开关互不串线，
         * 与 status_lyric 拆分的理由一致）。存档 `dynamic_island`，显示策略在
         * 原生侧：开关开着 + 播放中才挂窗，暂停宽限 6s 后撤下。
         */
        "island_toggle" -> DynamicIsland.toggleState(Sy.app)
        "island_state" -> DynamicIsland.stateJson()

        /* ---- 锁屏播放页 ---- */
        // 立刻预览一次（手动打开；不点亮屏幕，也不会因为开关一变就自己跳过去）
        "lock_show" -> { MainActivity.inst?.previewLockPanel(); null }
        // 开关态 + 是不是小米 + 小米「锁屏显示」放不放行 + 上次拉起有没有被系统拦
        "lock_state" -> LockScreen.stateJson(Sy.app)
        "lock_toggle" -> {
            /*
             * 缺权限时**不打开开关**，也不在这里跳系统页 —— 前端会弹一个
             * 「开启锁屏播放页需要两项权限」的弹窗，让用户逐项去开启
             * （用户 2026-12-02：「点击开关以后在弹窗中显示，不要直接显示，
             * 他也不会去点」——常驻那行没人看）。
             */
            val wantOn = !LockScreen.enabled(Sy.app)
            if (wantOn && !LockScreen.canCrossApp(Sy.app)) {
                LockScreen.stateJson(Sy.app).put("needPermission", true).put("need", "overlay")
            } else if (wantOn && LockScreen.bgPopupMissing(Sy.app)) {
                /*
                 * 「后台弹出界面」没给也**不许打开**（用户 2026-11-29）。
                 *
                 * 它和悬浮窗是同一件事的两道闸：缺了它熄屏跨应用拉起会被系统直接拦掉，
                 * 开关开着的唯一后果是「界面说开着、真锁屏时什么都不弹」——比开不了更糟。
                 * 判定只看 [LockScreen.bgPopupMissing]（MIUI 明确 deny）；
                 * 华为/荣耀读不到时不算缺，否则永远打不开（见该函数的注释）。
                 */
                LockScreen.stateJson(Sy.app).put("needPermission", true).put("need", "bgpopup")
            } else {
                LockScreen.setEnabled(Sy.app, wantOn)
                /* 关掉的那一刻用户不该还留在这一屏上（他刚说了不要） */
                if (!wantOn) MainActivity.inst?.hideLockPanel(false)
                val st = LockScreen.stateJson(Sy.app)
                /*
                 * 开关**照开**，但「后台弹出界面」这一项读不到 / 没确认时，
                 * 把权限窗摆一次（前端 permHint → permDone 态：已开启 + 列出待确认项）。
                 *
                 * 以前这里只在「缺」的时候弹，非小米 ROM 上这项永远读不到、
                 * 永远不算缺，于是那个入口一辈子没出现过（用户 2026-12-12 报的正是这个）。
                 * 只弹一次，见 LockScreen.hintBgPopupOnce。
                 */
                if (wantOn) {
                    try { if (LockScreen.hintBgPopupOnce(Sy.app)) st.put("permHint", true) } catch (_: Exception) {}
                }
                st
            }
        }
        // 跳系统「显示在其他应用上层」授权页（锁屏页跨应用拉起的前置条件）
        "overlay_perm_open" -> JSONObject().put("ok", LockScreen.requestOverlayPerm(Sy.app))
        // 打开系统里「锁屏显示」那一页（小米的权限编辑器 / 其他系统的应用详情）
        "lock_perm_open" -> JSONObject().put("ok", LockScreen.openPermissionEditor(Sy.app))
        // 打开「后台弹出界面」那一页（MIUI 权限编辑器 / 华为·荣耀应用启动管理 / 其他=应用详情）
        "bgpopup_perm_open" -> JSONObject().put("ok", LockScreen.openBgPopupEditor(Sy.app))
        /*
         * 诊断用：现在的歌词镜像 + 熄屏拉起的前置条件。
         *
         * release 包在华为不出 logcat，只能靠这个命令把时间轴有没有生效、
         * 上一次拉起有没有被拦读出来。
         */
        "lock_diag" -> JSONObject().apply {
            put("cur", NowPlaying.cur)
            put("next", NowPlaying.next)
            put("pos", NowPlaying.pos)
            put("prog", NowPlaying.prog.toDouble())
            put("around", org.json.JSONArray(NowPlaying.around))
            put("timeline", NowPlaying.hasTimeline())
            put("enabled", LockScreen.enabled(Sy.app))
            /* 缺权限时这里是 false —— 「锁屏页不出来」第一时间看这一项 */
            put("saw", LockScreen.canCrossApp(Sy.app))
            put("prefOn", LockScreen.prefOn(Sy.app))
            put("fg", MainActivity.foregroundNow())
        }

        /* ---- 播放页全屏化：隐藏 / 恢复系统栏 ---- */
        // 前端进播放页时 hide=true，退出时 hide=false；隐藏后安全区重算（top→0），
        // 页头自然顶到屏幕最上沿——「顶部空着一截」就是状态栏 + 给它让的安全区
        "sysbars" -> { (web.context as? MainActivity)?.setSystemBarsHidden(a.optBoolean("hide", false)); null }

        /* ---- 出网 ---- */
        "net_request" -> {
            val req = a.optJSONObject("req") ?: JSONObject()
            val headers = HashMap<String, String>()
            req.optJSONObject("headers")?.let { h ->
                for (k in h.keys()) headers[k] = h.optString(k)
            }
            val url = req.optString("url")
            val t0 = System.currentTimeMillis()
            try {
                Http.request(
                    url = url,
                    method = req.optString("method", "GET"),
                    headers = headers,
                    body = if (req.has("body") && !req.isNull("body")) req.optString("body") else null,
                    timeoutMs = req.optInt("timeout", 10_000),
                    // 文件上传是 multipart 字节，不能走上面的文本字段（见 Http.request 的注释）
                    bodyB64 = if (req.has("bodyB64") && !req.isNull("bodyB64")) req.optString("bodyB64") else null,
                    wantBytes = req.optBoolean("wantBytes", false),
                ).also { r ->
                    /*
                     * 慢请求与非 2xx 都留一行。
                     *
                     * 2026-12-04 排「歌加载不出来」时，日志里只有前端那句
                     * 「网络不稳」——分不清是网慢、接口 403、还是自己把线程池挤爆。
                     * 记 host（不记完整 URL：里面带签名与 key）足够定位是哪家平台，
                     * 也足够区分「3 秒才回」和「回了 404」。
                     */
                    val ms = System.currentTimeMillis() - t0
                    /* 拿到响应 = 网络是通的：把「被系统挂起」的记账清掉（见 NetHealth） */
                    NetHealth.noteOk()
                    val st = r.optInt("status", 200)
                    if (ms > 2_500 || st >= 400) {
                        LockScreen.trace("net ${ms}ms st=$st ${hostOf(url)}")
                    }
                }
            } catch (e: Throwable) {
                val ms = System.currentTimeMillis() - t0
                LockScreen.trace("net fail ${ms}ms ${hostOf(url)} ${e.message}")
                /* 瞬间失败连成片 = 网被系统挂起了，不是歌坏了（见 NetHealth） */
                NetHealth.noteFail(ms, e.message)
                throw e
            }
        }
        "probe_audio_url" -> {
            val u = a.optString("url")
            val t0 = System.currentTimeMillis()
            Http.probe(u).also { r ->
                val ms = System.currentTimeMillis() - t0
                val st = r.optInt("status")
                /* 0 = 连状态码都没拿到（DNS/连接失败）；403 是「地址失效」最常见的长相 */
                if (ms > 2_500 || st >= 400 || st == 0) {
                    LockScreen.trace("probe ${ms}ms st=$st got=${r.optInt("got")} ${hostOf(u)}")
                }
            }
        }
        "local_audio_duration" -> Library.duration(a.optString("path"))

        /* ---- 版本 / 外链（更新弹窗用，和桌面端 check_update / open_url 对齐）---- */
        "app_version" -> BuildConfig.VERSION_NAME
        /*
         * 电池优化白名单（Doze）。
         *
         * 为什么必须在设置里给入口：在线曲目是边下边放的，而 Doze 一进入就会
         * **掐掉后台网络**（wakelock 挡不住，它管的是 CPU 和 WiFi 低功耗，不是网络策略）。
         * 用户遇到的就是「放着放着停了，本地缓存的歌一点事没有」——因为本地不需要网。
         * 加入白名单后 Doze 不再限制本应用，这是唯一能根治的一步。
         */
        "battery_state" -> JSONObject().put(
            "ignoring",
            (Sy.app.getSystemService(android.content.Context.POWER_SERVICE) as android.os.PowerManager)
                .isIgnoringBatteryOptimizations(Sy.app.packageName),
        )
        "battery_open" -> {
            val pkg = Sy.app.packageName
            val flags = Intent.FLAG_ACTIVITY_NEW_TASK
            /*
             * 「为这个包请求忽略电池优化」的对话框。原生安卓会弹一个「是否允许」的确认框，
             * 但**华为/荣耀把这个 action 直接重定向到「应用信息」页**（EMUI 14.0.0.770 实测），
             * 那里一个开关都没有，用户点完只会更迷。
             */
            val direct = Intent(
                android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                android.net.Uri.parse("package:$pkg"),
            ).addFlags(flags)
            /* 「电池优化」列表页：左上角可切「所有应用」，有搜索框，找到疏音点进去选「允许」 */
            val list = Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                .addFlags(flags)
            /* 最后的兜底：应用信息页（用户从「耗电详情」也能摸到） */
            val info = Intent(
                android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                android.net.Uri.parse("package:$pkg"),
            ).addFlags(flags)

            val mfr = (android.os.Build.MANUFACTURER + " " + android.os.Build.BRAND).lowercase()
            val emui = mfr.contains("huawei") || mfr.contains("honor")
            fun open(i: Intent): Boolean = try {
                Sy.app.startActivity(i)
                true
            } catch (_: Throwable) {
                false
            }
            /*
             * 华为先给列表页（那个重定向没救），其余 ROM 先给确认框（少两步）。
             * 前一个打不开再试下一个，全灭才落到应用信息页。
             */
            val order = if (emui) listOf(list, direct, info) else listOf(direct, list, info)
            order.any { open(it) }
        }
        /*
         * 「解锁后回到锁屏前的应用」这一组已经撤了（连同 PACKAGE_USAGE_STATS 与 PrevApp.kt）。
         *
         * 根因：安卓没有「退回上一个应用」的 API，`moveTaskToBack` 语义就是按 Home；
         * 想还原只能读使用情况访问的应用切换记录，真机上判不准（华为浏览器被判成
         * 「不可返回」，照样落桌面），还要额外一个系统权限。见 `LockScreen` 里的说明。
         */
        "open_url" -> {
            val u = a.optString("url")
            if (!u.startsWith("http://") && !u.startsWith("https://")) {
                throw IllegalArgumentException("只支持 http/https 链接")
            }
            val it = Intent(Intent.ACTION_VIEW, android.net.Uri.parse(u))
            it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            Sy.app.startActivity(it)
            null
        }

        /*
         * 应用内更新：下 APK + 拉起系统安装器（见 UpdateApk）。
         *
         * 进度走事件 `app://update-dl`（{pct,got,total}），不走返回值——
         * 一次下载要推几十次，没有哪个调用方能等；返回值只报最终结果
         * `{status:"installed"|"need_perm", path}`。
         */
        "update_download" -> {
            val urls = ArrayList<String>()
            a.optJSONArray("urls")?.let { arr ->
                for (i in 0 until arr.length()) urls.add(arr.optString(i))
            }
            /* 兼容单地址调用，省得以后改前端还要动这里 */
            if (urls.isEmpty()) urls.add(a.optString("url"))
            UpdateApk.downloadAndInstall(urls, a.optString("name", "shuyin-update.apk")) { p ->
                emit("app://update-dl", p.toString())
            }
        }
        /* 从「安装未知应用」设置页回来之后续装（文件还在缓存里） */
        "update_install" -> UpdateApk.installDownloaded(a.optString("path")) { p ->
            emit("app://update-dl", p.toString())
        }

        /*
         * 「在文件夹中显示」：安卓没有等价的公开接口，见 `Paths`。
         * 回 `{ opened, copied, path }` —— 前端按结果给不同提示，
         * 不能像以前那样 `if (!isTauri) return` 静默什么都不做。
         */
        "reveal_path" -> Paths.reveal(a.optString("path"))

        /* ---- 系统分享 ----
         *
         * 前端原来走 `navigator.share`：WebView 里**根本不存在**这个 API，
         * 于是每次都掉到「复制文本」的兜底上，用户点了看不出任何反应
         * （原话：「现在的分享按钮点不了」）。安卓的正解是拉起系统分享面板，
         * 微信 / QQ / 短信都在里面，也不需要我们申请任何权限。
         */
        "share_text" -> {
            val text = a.optString("text")
            if (text.isBlank()) throw IllegalStateException("没有可分享的内容")
            val send = Intent(Intent.ACTION_SEND).apply {
                type = "text/plain"
                putExtra(Intent.EXTRA_TEXT, text)
                val subject = a.optString("title")
                if (subject.isNotBlank()) putExtra(Intent.EXTRA_SUBJECT, subject)
            }
            val chooser = Intent.createChooser(send, a.optString("chooser", "分享到"))
            val latch = java.util.concurrent.CountDownLatch(1)
            var err: String? = null
            web.post {
                try {
                    chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    Sy.app.startActivity(chooser)
                } catch (e: Exception) {
                    err = e.message ?: "打不开分享面板"
                } finally {
                    latch.countDown()
                }
            }
            latch.await(4, java.util.concurrent.TimeUnit.SECONDS)
            err?.let { throw IllegalStateException("分享失败：$it") }
            true
        }

        /*
         * 分享一张图（卡片图，前端 canvas 画的 base64 PNG）。
         *
         * 走的还是系统分享面板，但附件必须是一个**别的应用能读到的 uri**：
         * 直接给 `file://` 路径在 Android 7 以上会抛 FileUriExposedException，
         * 所以先落到 `cacheDir/share/`，再用 FileProvider 换成 content:// 并
         * 授予临时读权限。`file_paths.xml` 里必须登记这个目录，缺了就
         * IllegalArgumentException（failed to find configured root）。
         *
         * 微信收到带附件的 ACTION_SEND 时只认附图，EXTRA_TEXT 会被忽略——
         * 所以文字说明只是尽量给，不能指望它显示。
         */
        "share_image" -> {
            val b64 = a.optString("b64")
            if (b64.isBlank()) throw IllegalStateException("没有可分享的图片")
            val bytes = try {
                Base64.decode(b64, Base64.NO_WRAP)
            } catch (e: IllegalArgumentException) {
                throw IllegalStateException("图片数据坏了")
            }
            val dir = File(Sy.app.cacheDir, "share").apply { mkdirs() }
            /* 每次清一遍：上一张图分享完就没用了，攒着白占空间。
               只删一分钟以前的——正在被分享面板引用的那张还在读，删了对方就裂。 */
            dir.listFiles()?.forEach { if (System.currentTimeMillis() - it.lastModified() > 60_000) it.delete() }
            /* 文件名带时间戳：同一个路径反复覆盖时，有的目标 App 会缓存上一次的图，
               分享出去就是上一首歌的封面 */
            val stamp = System.currentTimeMillis()
            val f = File(dir, "share-$stamp.png")
            f.writeBytes(bytes)
            val uri = androidx.core.content.FileProvider.getUriForFile(Sy.app, "${Sy.app.packageName}.fileprovider", f)
            val send = Intent(Intent.ACTION_SEND).apply {
                type = "image/png"
                putExtra(Intent.EXTRA_STREAM, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                /*
                 * **不带 EXTRA_TEXT。**
                 *
                 * 2026-12-13 用户报「选图片和选文字发出去效果一样，都是卡片」——
                 * 微信收到「图 + 文本」时按文本那条渲染成链接卡片（文本里有我们
                 * 的网址），图被丢掉。卡片图上已经有歌名、歌手和官网二维码，
                 * 不需要再塞一段文字。
                 */
            }
            val chooser = Intent.createChooser(send, "分享歌曲").apply {
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            val latch = java.util.concurrent.CountDownLatch(1)
            var err: String? = null
            web.post {
                try {
                    chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    Sy.app.startActivity(chooser)
                } catch (e: Exception) {
                    err = e.message ?: "打不开分享面板"
                } finally {
                    latch.countDown()
                }
            }
            latch.await(4, java.util.concurrent.TimeUnit.SECONDS)
            err?.let { throw IllegalStateException("分享失败：$it") }
            true
        }

        /* ---- 其他应用「打开方式」送进来的音源脚本 ---- */
        /* 启动时那一次（进程还没起来的 intent）由 MainActivity 存在这里，取走即清空 */
        "take_open_file" -> MainActivity.takePendingOpen()?.let { JSONObject(it) }
        "import_source_staged" -> {
            val path = a.optString("path")
            if (path.isBlank()) throw IllegalStateException("缺少文件")
            Sources.importFile(path, a.optString("name"))
        }

        /* ---- 音源清单 ---- */
        "sources_default_dir" -> Sy.sourcesDir.absolutePath
        "list_source_scripts" -> Sources.list()
        "import_source_text" -> Sources.importText(a.optString("name"), a.optString("code"))
        "import_source_url" -> Sources.importUrl(a.optString("url"), a.optString("name"))
        /* GitHub / Gitee 仓库目录：先列（预览），确认后再批量导入 */
        "source_repo_list" -> Sources.listRepo(a.optString("url"))
        "source_repo_import" -> {
            val selected = a.optJSONArray("selected") ?: JSONArray()
            val names = buildSet {
                for (i in 0 until selected.length()) {
                    selected.optString(i).trim().takeIf { it.isNotEmpty() }?.let(::add)
                }
            }
            Sources.importRepo(a.optString("url"), names)
        }
        /*
         * 选择脚本文件（可多选在安卓 SAF 里没有，一次一个）：拉起系统文件选择器，
         * 读出文本（content:// 与普通路径都认，见 readAnyBytes）后走 importText 落清单。
         * 以前这里直接抛「请用粘贴脚本或从链接导入」——设置页那颗「选择脚本文件」
         * 按下去只弹一行错误，文件选择器根本不出现（用户 2026-12-01）。
         */
        "import_source_files" -> {
            val latch = java.util.concurrent.CountDownLatch(1)
            val picked = arrayOfNulls<String>(2)  // [uri, name]
            web.post {
                (web.context as? MainActivity)?.pickSourceFile { uri, name ->
                    picked[0] = uri
                    picked[1] = name
                    latch.countDown()
                } ?: latch.countDown()
            }
            /*
             * 等用户从系统选择器回来。
             *
             * **不能短**（原 15 秒）：在文件管理器里翻目录、找那个歌单，二三十秒很正常，
             * 一超时就返回空、前端当「用户取消」，导入静默失败（2026-12-02 实测：
             * 第二次点导入隔了 29 秒才点文件，命令早已超时返回 null）。
             * 只有取消/选中才会 countDown，正常不会等满；池子 12 线程，占一个可接受。
             */
            latch.await(600, java.util.concurrent.TimeUnit.SECONDS)
            val uri = picked[0]
            if (uri == null) {
                /* 用户取消：回空数组，前端 `if (!names.length) return` 静默收场 */
                org.json.JSONArray()
            } else {
                val bytes = readAnyBytes(uri)
                if (bytes.size > 8 * 1024 * 1024) throw IllegalStateException("文件超过 8MB，不像音源脚本")
                /* 名字去掉扩展名（和「其他应用打开」那条 importFile 的命名一致）；
                   编码兜底也照抄：UTF-8 解出来带替换符就当 GB18030（老脚本常见） */
                val rawName = (picked[1] ?: "source.js").substringBeforeLast('.')
                val utf8 = String(bytes, Charsets.UTF_8)
                val code = if (utf8.contains('\uFFFD')) String(bytes, charset("GB18030")) else utf8
                val real = Sources.importText(rawName, code)
                org.json.JSONArray().put(real)
            }
        }
        "delete_source_script" -> { Sources.delete(a.optString("path")); null }

        /* ---- 下载 ----
         *
         * 落点是**公共存储**（`Music/疏音` 或用户自选的文件夹），见 `DownloadStore`。
         * 前端传下来的 `dest` 只用来取文件名 + 当进度表的 key——安卓上
         * 「目录」由原生自己决定（MediaStore / SAF 都没有「随便写一个绝对路径」这回事）。
         */
        "downloads_dir" -> DownloadStore.displayDir()
        /* 目录 + 是不是自选的（前端启动时以原生为准，别被过期的 localStorage 带偏） */
        "downloads_state" -> DownloadStore.stateJson()
        /* 恢复默认：清掉自选的 SAF 授权，回到公共「音乐/疏音」 */
        "downloads_reset_dir" -> {
            DownloadStore.setTree(null)
            DownloadStore.displayDir()
        }
        /* 选目录：拉起系统文件夹选择器，等待用户回来（Binder 线程阻塞，同 pick_playlist_file） */
        "download_pick_dir" -> {
            val latch = java.util.concurrent.CountDownLatch(1)
            val picked = arrayOfNulls<String>(1)
            web.post {
                val act = web.context as? MainActivity
                if (act == null) {
                    latch.countDown()
                } else {
                    act.pickDownloadDir { uri ->
                        picked[0] = uri
                        latch.countDown()
                    }
                }
            }
            /*
             * 用户在系统选择器里翻很久是常事（找目录、建新文件夹、翻两层）。
             * 给 10 分钟；就算这里超时了，MainActivity 那侧也已经把选择存好并推过事件，
             * 界面不会停在旧路径上。
             */
            latch.await(600, java.util.concurrent.TimeUnit.SECONDS)
            val uri = picked[0]
            if (uri != null) DownloadStore.setTree(android.net.Uri.parse(uri))
            DownloadStore.stateJson(cancel = uri == null)
        }
        "download_track" -> {
            val dest = a.optString("dest")
            val url = a.optString("url")
            try {
                /*
                 * 两种 dest，两条路：
                 *   · 绝对路径（以 / 开头）= 播放缓存要的「写到这个文件」，
                 *     直写、不发布——见 DownloadStore.writeTo 里那段说明；
                 *   · 单纯文件名 = 用户点「下载」，按老规矩落进公共音乐目录。
                 *
                 * 以前不区分，缓存的绝对路径被当成文件名发布到了 Music/疏音，
                 * 缓存目录永远是空的（`cache_lookup` 100% miss），
                 * 顺带把用户音乐库塞满 `online_*` 副本。
                 */
                if (dest.startsWith("/")) {
                    DownloadStore.writeTo(url, java.io.File(dest)) { done, total ->
                        dl[dest] = longArrayOf(done, total)
                    }
                } else {
                    DownloadStore.save(url, dest) { done, total ->
                        dl[dest] = longArrayOf(done, total)
                    }
                }
            } finally {
                dl.remove(dest)
            }
        }
        "download_progress" -> {
            val e = dl[a.optString("dest")] ?: throw IllegalStateException("no task")
            JSONArray().put(e[0]).put(e[1])
        }

        /* ---- 播放缓存 ---- */
        "cache_lookup" -> {
            val f = cacheFile(a.optString("key"), a.optString("ext"))
            if (f.exists() && f.length() > 0) {
                /* 淘汰按 mtime 从旧到新删，命中必须刷新「最后使用时间」——
                 * 三个月前缓存、每天在听的歌不 touch 就会被当成最久没用先删 */
                f.setLastModified(System.currentTimeMillis())
                f.absolutePath
            } else null
        }
        "cache_slot" -> cacheFile(a.optString("key"), a.optString("ext")).absolutePath
        "cache_drop" -> cacheFile(a.optString("key"), a.optString("ext")).delete()
        "cache_size" -> dirSize(Sy.cacheAudio) + dirSize(Sy.covers)
        "cache_clear" -> {
            val before = dirSize(Sy.cacheAudio) + dirSize(Sy.covers)
            Sy.cacheAudio.listFiles()?.forEach { it.deleteRecursively() }
            Sy.covers.listFiles()?.forEach { it.deleteRecursively() }
            before
        }
        /* 缓存目录所在卷可用字节（配额封顶用） */
        "disk_free" -> runCatching {
            android.os.StatFs(Sy.cacheAudio.absolutePath).availableBytes
        }.getOrDefault(0L)
        /*
         * 削到 maxBytes 以内：音频、封面（cacheDir/covers 里的本地曲目封面）、
         * 歌词一视同仁，按最后修改时间从旧到新删。只碰这两个目录的直属文件。
         */
        "cache_prune" -> pruneCache(a.optLong("maxBytes"))
        /* 批量 stat（删完缓存清理索引）：传路径数组，回布尔数组 */
        "cache_stat" -> {
            val arr = a.getJSONArray("paths")
            val out = JSONArray()
            for (i in 0 until arr.length()) {
                out.put(File(arr.getString(i)).isFile)
            }
            out
        }
        /* 旧版本把缓存副本误发布到了 Music/疏音，见 DownloadStore.purgeCacheCopies */
        "cache_orphans" -> {
            val r = DownloadStore.cacheCopies()
            JSONObject().put("count", r[0]).put("bytes", r[1])
        }
        "cache_orphans_clean" -> {
            val r = DownloadStore.purgeCacheCopies()
            JSONObject().put("count", r[0]).put("bytes", r[1])
        }
        "cache_dir" -> JSONObject().put("dir", Sy.cacheAudio.absolutePath).put("custom", false)
        // 安卓没有「换缓存目录」这个概念（应用私有目录是最优解），按要求返回默认值即可
        "cache_set_dir" -> JSONObject()
            .put("dir", Sy.cacheAudio.absolutePath)
            .put("custom", false)
            .put("moved", 0)
            .put("failed", 0)

        /* ---- 文件（导入歌单 / 配置包 / 歌词导出） ---- */
        "read_text_abs" -> readAnyText(a.optString("path"))
        /* 分享链接唤起：`shuyin://song?p=tx&id=…`，取走即清（见 MainActivity.captureLink） */
        "take_deeplink" -> MainActivity.takeLink()
        /* 字节太大会把 JSON 撑爆（还得转义），按 base64 文本回；前端 atob 回字节 */
        "read_bin_abs" -> android.util.Base64.encodeToString(
            readAnyBytes(a.optString("path")), android.util.Base64.NO_WRAP,
        )
        /* 与 read_bin_abs 同一份字节，命名对齐桌面那条 `read_b64_abs`：
           分享卡片要把封面塞进 data: URL 喂 canvas，只要 base64 这一种形状 */
        "read_b64_abs" -> android.util.Base64.encodeToString(
            readAnyBytes(a.optString("path")), android.util.Base64.NO_WRAP,
        )
        "write_text_abs" -> { File(a.optString("path")).writeText(a.optString("text")); null }
        /* 歌词走「下载/疏音」：分区存储只允许非媒体文件落到 Download，见 DownloadStore.textDir */
        "save_lyrics_file" -> DownloadStore.saveText(a.optString("path"), a.optString("text"))
        "pick_save_file" -> null
        /* SAF 选文件是异步的，命令模型是同步的：挂线程池等 MainActivity 的回调 */
        "pick_playlist_file" -> {
            val latch = java.util.concurrent.CountDownLatch(1)
            val picked = arrayOfNulls<String>(1)
            val pickedName = arrayOfNulls<String>(1)
            web.post {
                (web.context as? MainActivity)?.pickPlaylistFile { uri, name ->
                    picked[0] = uri
                    pickedName[0] = name
                    latch.countDown()
                } ?: latch.countDown()
            }
            /* 等用户从系统选择器回来。10 分钟足够翻目录，见上面 pick_source_file 的注释 */
            latch.await(600, java.util.concurrent.TimeUnit.SECONDS)
            /*
             * 契约 `{path, name}`，**不能只回 URI 字符串**。
             *
             * 前端 `bridge.pickPlaylistFile()` 声明的是 `{path, name}`，读的是
             * `picked.path`；回裸字符串时 `.path` 是 undefined，invoke 序列化把
             * path 键丢掉，原生 `optString("path")` 拿到空串 → `File("").readBytes()`
             * 抛 `open failed: ENOENT (No such file or directory)`（用户 2026-12-02）。
             */
            val uri = picked[0]
            if (uri.isNullOrEmpty()) null
            else JSONObject().put("path", uri).put("name", pickedName[0] ?: "歌单")
        }

        /* ---- 平台登录：内嵌官方登录页，抓 cookie ---- */
        "platform_login" -> {
            val src = a.optString("source")
            if (src.isBlank()) throw IllegalStateException("缺少平台标识")
            /*
             * `force` = 「别认已存的凭证，让我真登一次」。
             * 前端在「校验失败 / 本来就是重新登录」时会带它；漏传的话登录窗会
             * 带着旧 cookie 秒返回 → 校验又失败 → 用户看到的是「跳一下就弹回来」。
             */
            val force = a.optBoolean("force", false)
            val latch = java.util.concurrent.CountDownLatch(1)
            val out = arrayOfNulls<JSONObject>(1)
            web.post {
                val act = web.context as? MainActivity
                if (act == null) {
                    out[0] = JSONObject().put("ok", false).put("error", "登录窗打不开")
                    latch.countDown()
                } else {
                    act.platformLogin(src, force) { r ->
                        out[0] = r
                        latch.countDown()
                    }
                }
            }
            // 登录要等用户收短信 / 一轮轮点验证码，比选文件久得多：给 31 分钟（窗口自己 30 分钟才超时）
            latch.await(31, java.util.concurrent.TimeUnit.MINUTES)
            out[0]?.toString() ?: JSONObject().put("ok", false).put("error", "登录窗没有返回").toString()
        }

        /* ---- 桌面端专属 / 安卓无对应物：一律安全地当成「什么都不用做」 ---- */
        "show_main", "hide_main", "apply_min_size", "boot_ok",
        "tray_state", "tray_hide", "tray_fit", "tray_action",
        "hotkeys_apply", "hotkeys_clear", "now_meta_set",
        "lyrics_open", "lyrics_close", "lyrics_hide", "lyrics_visible",
        "lyrics_set_locked", "lyrics_is_locked",
        "musicdesk_open", "musicdesk_close", "musicdesk_visible", "musicdesk_set_layer",
        "desk_lock_enter", "desk_lock_exit" -> null

        "diag_log" -> {
            Log.i("Shuyin", a.optString("event") + " :: " + a.optString("detail"))
            null
        }

        else -> throw IllegalStateException("安卓端未实现：$cmd")
    }

    /* ---------------- 小工具 ---------------- */

    private fun cacheFile(key: String, ext: String): File {
        val safe = key.replace(Regex("[^0-9a-zA-Z_\\-]"), "_").ifBlank { "x" }
        val e = ext.trimStart('.').ifBlank { "bin" }
        return File(Sy.cacheAudio, "$safe.$e")
    }

    private fun dirSize(dir: File): Long {
        var n = 0L
        dir.listFiles()?.forEach { f -> n += if (f.isDirectory) dirSize(f) else f.length() }
        return n
    }

    /**
     * 把缓存削到 `maxBytes` 以内：按最后修改时间从旧到新删，返回释放的字节数。
     *
     * 音频（`cacheDir/audio`）和本地曲目封面（`cacheDir/covers`）一起算——两者
     * 都是「删了能重建」的东西，只是落点不同；歌词和在线封面本来就在 audio 目录里。
     * 只处理这两个目录的直属文件：不递归、不碰用户主动下载的任何歌。
     */
    private fun pruneCache(maxBytes: Long): Long {
        if (maxBytes <= 0L) return 0L
        val files = ArrayList<File>()
        var total = 0L
        for (dir in arrayOf(Sy.cacheAudio, Sy.covers)) {
            dir.listFiles()?.forEach { f ->
                if (f.isFile) {
                    files.add(f)
                    total += f.length()
                }
            }
        }
        if (total <= maxBytes) return 0L
        files.sortBy { it.lastModified() }
        var freed = 0L
        for (f in files) {
            if (total <= maxBytes) break
            val n = f.length()
            if (f.delete()) {
                total -= n
                freed += n
            }
        }
        return freed
    }

    private fun send(action: String, vararg extras: Pair<String, Any>) {
        val i = Intent(Sy.app, PlaybackService::class.java).setAction(action)
        for ((k, v) in extras) {
            when (v) {
                is String -> i.putExtra(k, v)
                is Int -> i.putExtra(k, v)
                is Boolean -> i.putExtra(k, v)
                is Float -> i.putExtra(k, v)
                is Double -> i.putExtra(k, v)
                is Long -> i.putExtra(k, v)
            }
        }
        try {
            /*
             * 停止 → 走普通 startService。
             *
             * `startForegroundService` 要求 5 秒内必须 startForeground，而停止这条路
             * 一进来就 stopForeground + stopSelf，容易被系统判成「没兑现承诺」；
             * 而且清空队列那一刻服务本来就不该再以「前台」身份被拉起来——
             * 被拉起来就会重新挂一张空的通知（MIUI 上就是那块白板）。
             */
            if (action == PlaybackService.ACT_STOP) Sy.app.startService(i)
            else if (android.os.Build.VERSION.SDK_INT >= 26) Sy.app.startForegroundService(i)
            else Sy.app.startService(i)
        } catch (e: Exception) {
            Log.w("Shuyin", "启动播放服务失败：${e.message}")
        }
    }

    /**
     * 下载到指定路径（dest 由前端按「下载目录 + 文件名」拼好）。
     * 单线程顺序写：音乐文件几 MB 到几十 MB，分段并发在手机上收益不大，
     * 反而容易把弱网下的连接数打满。
     */
    /* ---------------- SAF / 混合路径读取 ---------------- */

    /**
     * 读文本：`content://`（SAF 选的）与普通路径都认。
     * 编码顺序 UTF-8 → GB18030，与桌面 Rust 的 read_text_abs 保持一致
     * （大量国产 APP 导出的 txt 是 GBK）。
     */
    private fun readAnyText(p: String): String {
        val bytes = readAnyBytes(p)
        return try { String(bytes, Charsets.UTF_8) }
        catch (_: Exception) { String(bytes, charset("GB18030")) }
    }

    /** 读字节（lxmc 这类 gzip 容器）。超过 16MB 当不是歌单文件拒绝，与桌面一致 */
    private fun readAnyBytes(p: String): ByteArray {
        if (p.startsWith("content://")) {
            val uri = android.net.Uri.parse(p)
            web.context.contentResolver.openInputStream(uri)?.use { input ->
                val out = java.io.ByteArrayOutputStream()
                val buf = ByteArray(64 * 1024)
                var total = 0L
                while (true) {
                    val n = input.read(buf)
                    if (n <= 0) break
                    total += n
                    if (total > 16 * 1024 * 1024) throw IllegalStateException("文件超过 16MB，疑似不是歌单文件")
                    out.write(buf, 0, n)
                }
                return out.toByteArray()
            } ?: throw IllegalStateException("打不开这个文件")
        }
        val f = File(p)
        if (f.length() > 16 * 1024 * 1024) throw IllegalStateException("文件超过 16MB，疑似不是歌单文件")
        return f.readBytes()
    }
}
