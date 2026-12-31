package cn.shuyin.player

import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.InsetDrawable
import android.graphics.drawable.RippleDrawable
import android.content.res.ColorStateList
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import kotlin.math.roundToInt
import kotlin.math.sin

/** 系统状态栏拥有挖孔区的触摸事件。整个窗口放在安全区内，触摸沿用原生点击、长按判定。 */
object DynamicIsland {
    private const val PAUSE_GRACE_MS = 6000L
    private const val IDLE_COLLAPSE_MS = 5000L
    private val main = Handler(Looper.getMainLooper())
    private val prefs by lazy { Sy.app.getSharedPreferences("dynamic_island", Context.MODE_PRIVATE) }
    private val ink = Color.rgb(249, 249, 250)
    private val accent = Color.rgb(255, 206, 108)
    private val wm get() = Sy.app.getSystemService(Context.WINDOW_SERVICE) as WindowManager
    private var root: IslandView? = null
    private var title = ""
    private var artist = ""
    private var cover: Bitmap? = null
    private val hideTask = Runnable { if (!playing) hide() }
    private val collapseTask = Runnable { setExpanded(false) }

    val enabled get() = prefs.getBoolean("on", false)
    @Volatile var shown = false
        private set
    @Volatile var expanded = false
        private set
    @Volatile private var playing = false

    @Synchronized
    fun toggleState(ctx: Context): org.json.JSONObject {
        prefs.edit().putBoolean("on", !enabled).apply()
        main.post {
            if (!enabled) hide()
            else if (PlaybackService.playingNow()) {
                playing = true
                show(ctx.applicationContext)
            }
        }
        return stateJson()
    }

    fun stateJson() = org.json.JSONObject()
        .put("on", enabled)
        .put("shown", shown)
        .put("playing", playing)
        .put("saw", Settings.canDrawOverlays(Sy.app))

    fun setMeta(name: String, singer: String) {
        title = name
        artist = singer
        root?.bind()
    }

    // 播放服务在主线程推送，直接复用通知封面，无需额外下载。
    fun onPlaying(ctx: Context, now: Boolean, bitmap: Bitmap?) {
        val changed = now != playing
        playing = now
        cover = bitmap
        if (!enabled) return
        if (now) {
            main.removeCallbacks(hideTask)
            if (!shown) show(ctx.applicationContext)
        } else if (changed && shown) {
            main.postDelayed(hideTask, PAUSE_GRACE_MS)
        }
        root?.bind()
    }

    fun shutdown() {
        playing = false
        cover = null
        title = ""
        artist = ""
        hide()
    }

    private fun dp(value: Int) = (value * Sy.app.resources.displayMetrics.density).roundToInt()

    private fun show(ctx: Context) {
        if (shown || !Settings.canDrawOverlays(ctx)) return
        val view = IslandView(ctx)
        val type = if (Build.VERSION.SDK_INT >= 26) WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            else @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE
        val params = WindowManager.LayoutParams(
            WRAP_CONTENT, WRAP_CONTENT, type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            y = dp(2)
            if (Build.VERSION.SDK_INT >= 30) {
                setFitInsetsTypes(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
                setFitInsetsIgnoringVisibility(true)
            }
        }
        try {
            wm.addView(view, params)
        } catch (e: RuntimeException) {
            LockScreen.trace("island show failed ${e.javaClass.simpleName}")
            return
        }
        root = view
        shown = true
        notifyFrontend()
    }

    private fun hide() {
        main.removeCallbacks(hideTask)
        main.removeCallbacks(collapseTask)
        val view = root ?: return
        root = null
        try { wm.removeView(view) } catch (_: IllegalArgumentException) {}
        shown = false
        expanded = false
        notifyFrontend()
    }

    private fun setExpanded(value: Boolean) {
        val view = root ?: return
        if (expanded == value) return
        expanded = value
        view.layoutPill()
        view.alpha = 0.65f
        view.animate().alpha(1f).setDuration(150).start()
        scheduleCollapse()
    }

    private fun scheduleCollapse() {
        main.removeCallbacks(collapseTask)
        if (expanded) main.postDelayed(collapseTask, IDLE_COLLAPSE_MS)
    }

    private fun openApp() {
        setExpanded(false)
        try {
            Sy.app.startActivity(Intent(Sy.app, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            })
        } catch (_: RuntimeException) {
            Toast.makeText(Sy.app, "请允许疏音从后台打开应用", Toast.LENGTH_SHORT).show()
        }
    }

    private fun notifyFrontend() {
        PlaybackService.emit?.invoke("island://state", stateJson().toString())
    }

    private class IslandView(ctx: Context) : LinearLayout(ctx) {
        private val artwork = ImageView(ctx).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            clipToOutline = true
            background = GradientDrawable().apply {
                cornerRadius = dp(9).toFloat()
                setColor(Color.rgb(48, 47, 53))
            }
        }
        private val name = label(ink, 13f).apply { typeface = Typeface.DEFAULT_BOLD }
        private val singer = label(Color.rgb(183, 184, 194), 11f)
        private val wave = Wave(ctx)
        private val controls = LinearLayout(ctx)
        private val play = button("暂停", R.drawable.notif_pause) {
            PlaybackService.instance?.toggleFromUi()
        }
        private var shownCover: Bitmap? = null

        private fun label(color: Int, size: Float) = TextView(context).apply {
            setSingleLine()
            ellipsize = TextUtils.TruncateAt.END
            includeFontPadding = false
            setTextColor(color)
            textSize = size
        }

        private fun button(label: String, icon: Int, click: () -> Unit) = ImageButton(context).apply {
            contentDescription = label
            setImageResource(icon)
            setColorFilter(ink)
            setPadding(dp(11), dp(11), dp(11), dp(11))
            background = RippleDrawable(ColorStateList.valueOf(0x35ffffff), null,
                GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(Color.WHITE) })
            setOnClickListener { click(); scheduleCollapse() }
        }

        init {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            val info = LinearLayout(ctx).apply {
                orientation = VERTICAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(8), 0, 0, 0)
                addView(name)
                addView(singer, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(2) })
            }
            val summary = LinearLayout(ctx).apply {
                gravity = Gravity.CENTER_VERTICAL
                addView(artwork)
                addView(info, LayoutParams(0, MATCH_PARENT, 1f))
                setOnClickListener { if (expanded) setExpanded(false) else openApp() }
                setOnLongClickListener { setExpanded(!expanded); true }
            }
            addView(summary, LayoutParams(0, MATCH_PARENT, 1f))
            wave.contentDescription = "展开播放控制"
            wave.setOnClickListener { setExpanded(true) }
            wave.setOnLongClickListener { setExpanded(true); true }
            addView(wave, LayoutParams(dp(48), dp(48)))
            fun control(v: View) = controls.addView(v, LayoutParams(dp(48), dp(48)))
            control(button("上一首", R.drawable.notif_prev) { PlaybackService.sendAction("prev") })
            control(play)
            control(button("下一首", R.drawable.notif_next) { PlaybackService.sendAction("next") })
            addView(controls)
            layoutPill()
        }

        fun layoutPill() {
            val wide = expanded
            val inset = if (wide) 0 else dp(4)
            background = InsetDrawable(GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                intArrayOf(Color.rgb(36, 36, 42), Color.rgb(12, 12, 16)),
            ).apply {
                cornerRadius = dp(if (wide) 28 else 20).toFloat()
                setStroke(dp(1), 0x32ffffff)
            }, 0, inset, 0, inset)
            setPadding(dp(if (wide) 12 else 7), 0, dp(if (wide) 6 else 0), 0)
            val art = dp(if (wide) 42 else 28)
            artwork.layoutParams = LayoutParams(art, art)
            name.textSize = if (wide) 15f else 13f
            controls.visibility = if (wide) VISIBLE else GONE
            wave.visibility = if (wide) GONE else VISIBLE
            bind()
            requestLayout()
        }

        override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
            val width = dp(if (expanded) 344 else 154).coerceAtMost(resources.displayMetrics.widthPixels - dp(16))
            super.onMeasure(MeasureSpec.makeMeasureSpec(resolveSize(width, widthMeasureSpec), MeasureSpec.EXACTLY),
                MeasureSpec.makeMeasureSpec(dp(if (expanded) 68 else 48), MeasureSpec.EXACTLY))
        }

        override fun onConfigurationChanged(newConfig: Configuration) {
            super.onConfigurationChanged(newConfig)
            layoutPill()
        }

        fun bind() {
            val caption = title.ifBlank { "疏音" }
            if (name.text != caption) name.text = caption
            if (singer.text != artist) singer.text = artist
            singer.visibility = if (expanded && artist.isNotBlank()) VISIBLE else GONE
            if (shownCover !== cover || artwork.drawable == null) {
                shownCover = cover
                if (cover == null) artwork.setImageResource(R.mipmap.ic_launcher)
                else artwork.setImageBitmap(cover)
            }
            wave.setBeating(playing && !expanded)
            play.setImageResource(if (playing) R.drawable.notif_pause else R.drawable.notif_play)
            play.contentDescription = if (playing) "暂停" else "播放"
            play.setColorFilter(accent)
        }
    }

    private class Wave(ctx: Context) : View(ctx) {
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = accent }
        private var beating = false
        fun setBeating(now: Boolean) {
            if (beating == now) return
            beating = now
            invalidate()
        }

        override fun onDraw(canvas: Canvas) {
            val mid = height / 2f
            val phase = (android.os.SystemClock.uptimeMillis() % 1600) * Math.PI / 800
            val radius = resources.displayMetrics.density * 1.15f
            for (i in 0..4) {
                val x = width / 2f + dp(4) * (i - 2)
                val scale = if (beating) (0.68 + 0.32 * sin(phase * 2 + i * 1.5)).toFloat() else 0.25f
                val half = dp(10 - 2 * kotlin.math.abs(i - 2)) * scale
                canvas.drawRoundRect(x - radius, mid - half, x + radius, mid + half, radius, radius, paint)
            }
            if (beating && isShown) postInvalidateDelayed(80)
        }
    }
}
