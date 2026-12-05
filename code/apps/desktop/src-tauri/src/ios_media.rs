//! iOS 媒体相关的原生桥接：系统「正在播放」卡对账 + 桌面歌词心跳 + 歌词时间轴。
//!
//! 这里只留三件必须原生做的事：
//!   · `spawn_state_ticker`：曲终 / 暂停 / 接不上这些前端 JS 冻着时也发生的动作，
//!     由原生直接刷新系统媒体卡（MPNowPlayingInfoCenter）；
//!   · `lyric_timeline` + `spawn_pip_ticker`：整首歌词时间轴由原生按播放位置算
//!     当前句与句内进度，喂给画中画（桌面歌词）；
//!   · `shuyin_remote_command`：画中画窗口上的播放/切歌键与关窗通知。
//!
//! Swift 侧对应 `ios/ShuyinLyricsPiP.swift`。跨 Rust↔Swift 一律 dlsym
//! （静态 `extern "C"` 会在 cargo 阶段就因 Swift .o 还没生成而链接失败）。

use std::sync::OnceLock;
use tauri::AppHandle;

#[cfg(target_os = "ios")]
use tauri::Manager;

#[cfg(target_os = "ios")]
use crate::player::Player;

/// 全局 AppHandle：Swift 侧的 C 回调没有上下文可传，只能从这里取。
static APP: OnceLock<AppHandle> = OnceLock::new();

/* ------------------------------------------------------------------ */
/* 「我们自己正在收画中画窗」的时间窗                                   */
/* ------------------------------------------------------------------ */

/// 收画中画窗的截止时刻（单调时钟，None / 已过期 = 不在窗内）。
static PIP_CLOSING: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

/// 立窗：接下来的 `ms` 毫秒里，**收窗副作用**带来的播控命令一律作废。
///
/// 为什么要在 Rust 这一层再拦一道：Swift 侧的 `stopping` / `swallowUntil`
/// 只挡得住 AVKit 打给 delegate 的那次 `setPlaying(false)`。收窗时 iOS 还会
/// **另发一条系统媒体命令**（`MPRemoteCommandCenter.pauseCommand` /
/// `togglePlayPauseCommand`）——那条落到 `smtc::apple::dispatch`，Swift 完全
/// 看不见。2026-11-26 / 28 两次只修了 delegate 那条，所以 2026-11-29 用户
/// 第四次报「关闭桌面歌词，音乐跟着暂停」。
///
/// 收窗还会把 `AVAudioSession` 挂一下（AVKit 终止 PiP 播放）。窗过后补一次
/// `ensure_session`，避免「歌还在放但没声音」。
pub fn mark_pip_closing(ms: u64) {
    let until = std::time::Instant::now() + std::time::Duration::from_millis(ms);
    if let Ok(mut g) = PIP_CLOSING.lock() {
        *g = Some(until);
    }
    #[cfg(target_os = "ios")]
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(ms.min(1_200)));
        crate::smtc::ensure_session();
        let Some(app) = APP.get() else { return };
        let Some(p) = app.try_state::<Player>() else { return };
        /* 收窗后按引擎真值把系统卡重推一遍：别让收尾那一下把卡片留在暂停态 */
        let (_, playing, pos, dur) = p.state_lite();
        crate::smtc::refresh_state(playing, pos, dur);
    });
}

/// 现在是不是在「收画中画窗」的窗口里。
pub fn pip_closing() -> bool {
    let Ok(mut g) = PIP_CLOSING.lock() else { return false };
    match *g {
        Some(t) if std::time::Instant::now() < t => true,
        Some(_) => {
            *g = None;
            false
        }
        None => false,
    }
}

pub fn init(app: &AppHandle) {
    let _ = APP.set(app.clone());
    #[cfg(target_os = "ios")]
    {
        /* 取一次地址让链接器看见（CI 会校验这些符号都在），不能只靠 dlsym。 */
        let _keep = shuyin_remote_command as *const ();
        std::hint::black_box(_keep);
        /* 启动即申请通知授权：系统媒体卡与桌面歌词都属通知体系，首次「允许通知」正常。 */
        ffi::notif_bootstrap();
        /* 点亮 ShuyinLyricsPiP.swift 的 C 入口，防 -dead_strip 剥掉符号。 */
        crate::lyrics_pip::adopt();
        /* 点亮 ShuyinIsland.swift（灵动岛）的 C 入口，同理。 */
        crate::island::adopt();
        /* 系统卡状态对账 + 桌面歌词心跳。 */
        spawn_state_ticker();
        spawn_pip_ticker();
        spawn_island_ticker();
    }
}

/* ------------------------------------------------------------------ */
/* 歌词时间轴（原生按播放位置算当前句）                                */
/* ------------------------------------------------------------------ */

/// 一整首歌的歌词时间轴（秒, 文本），换歌时整表替换。
///
/// App 进后台后 WebView 的 JS 会被冻住，桌面歌词要显示的那一句得由原生自己算。
#[cfg(target_os = "ios")]
static LYRICS: std::sync::Mutex<(Vec<f64>, Vec<String>)> =
    std::sync::Mutex::new((Vec::new(), Vec::new()));

/// 一条歌词。字段与安卓 `lyric_timeline` 那条命令一致（`t` 秒 / `x` 文本）。
#[derive(serde::Deserialize)]
pub struct LyricLine {
    #[serde(default)]
    pub t: f64,
    #[serde(default)]
    pub x: String,
}

/// 前端把整首歌词的时间轴交过来（换歌时还会先发一条空表清场）。
#[tauri::command]
pub fn lyric_timeline(lines: Vec<LyricLine>) {
    #[cfg(not(target_os = "ios"))]
    {
        let _ = lines;
    }
    #[cfg(target_os = "ios")]
    {
        let mut ts = Vec::with_capacity(lines.len());
        let mut xs = Vec::with_capacity(lines.len());
        for l in lines {
            if l.x.is_empty() {
                continue;
            }
            ts.push(l.t);
            xs.push(l.x);
        }
        if let Ok(mut g) = LYRICS.lock() {
            *g = (ts, xs);
        }
    }
}

/// 没有时间轴（纯文本歌词 / 还没加载 / 已清表）：锁屏卡退回「歌名 + 歌手」。
pub const LYRIC_NONE: i64 = -1;
/// 有时间轴但还没唱到第一句（前奏）：卡上第一行放一个休止符占位。
///
/// 不这么做的话前奏那段会退回「第一行歌名、第二行歌手」，第一句一到又变成
/// 「第一行歌词、第二行歌名 - 歌手」——布局整个跳一次，很晃眼。
pub const LYRIC_INTRO: i64 = -2;

/// 二分找「这个秒数落在第几句」：`-1` = 还没到第一句（前奏），否则是句序号。
///
/// 抽成纯函数是为了能在开发机（Windows）上直接跑边界用例——整个模块的
/// 其余部分都挂在 `#[cfg(target_os = "ios")]` 上，交叉编译又不方便，
/// 二分少写一个 `<=` 就是「歌词永远慢一句」，这种错只能靠单测兜住。
///
/// 非 iOS 平台只有单测会调它（`line_now` 在那边恒返回「没歌词」），
/// 所以 `dead_code` 是预期内的。
#[cfg_attr(not(any(test, target_os = "ios")), allow(dead_code))]
pub(crate) fn line_index(ts: &[f64], pos: f64) -> i64 {
    let mut lo = 0usize;
    let mut hi = ts.len();
    while lo < hi {
        let mid = (lo + hi) / 2;
        if ts[mid] <= pos {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    lo as i64 - 1
}

/// 当前是第几句（锁屏卡用）：`(句序号, 文本)`。
///
/// 句序号是给心跳判「换句了没有」用的——换句那一刻要立刻重推锁屏卡，
/// 压在 1 秒的进度节拍上会慢半拍（一句 3~5 秒，半秒错位在大字卡上很明显）。
#[cfg(target_os = "ios")]
pub fn line_now(pos: f64) -> (i64, String) {
    let Ok(g) = LYRICS.lock() else {
        return (LYRIC_NONE, String::new());
    };
    let (ts, xs) = &*g;
    if ts.is_empty() {
        return (LYRIC_NONE, String::new());
    }
    match line_index(ts, pos) {
        /* 第一句之前（前奏）：没有正在唱的词，但布局不动（见 LYRIC_INTRO） */
        i if i < 0 => (LYRIC_INTRO, String::new()),
        i => (i, xs[i as usize].clone()),
    }
}

#[cfg(not(target_os = "ios"))]
pub fn line_now(_pos: f64) -> (i64, String) {
    (LYRIC_NONE, String::new())
}

#[cfg(test)]
mod tests {
    use super::line_index;

    /// 边界：前奏 / 正好卡在句首 / 句间 / 尾奏 / 空表。
    #[test]
    fn line_index_boundaries() {
        let ts = [5.0, 10.0, 20.0];
        assert_eq!(line_index(&ts, 0.0), -1, "前奏");
        assert_eq!(line_index(&ts, 4.999), -1, "第一句前一瞬");
        assert_eq!(line_index(&ts, 5.0), 0, "正好第一句");
        assert_eq!(line_index(&ts, 9.9), 0, "第一句里的末段");
        assert_eq!(line_index(&ts, 10.0), 1, "正好第二句");
        assert_eq!(line_index(&ts, 19.999), 1, "第二句里的末段");
        assert_eq!(line_index(&ts, 20.0), 2, "正好第三句");
        assert_eq!(line_index(&ts, 999.0), 2, "尾奏停在最后一句");
        assert_eq!(line_index(&[], 5.0), -1, "空表");
    }
}

/// 当前句 + 句内进度（0~1）。画中画的字幕要按进度逐字染色。
#[cfg(target_os = "ios")]
fn line_progress_at(pos: f64) -> (String, f64) {
    let Ok(g) = LYRICS.lock() else { return (String::new(), 0.0) };
    let (ts, xs) = &*g;
    if ts.is_empty() {
        return (String::new(), 0.0);
    }
    let mut lo = 0usize;
    let mut hi = ts.len();
    while lo < hi {
        let mid = (lo + hi) / 2;
        if ts[mid] <= pos {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    if lo == 0 {
        return (String::new(), 0.0);
    }
    let start = ts[lo - 1];
    let end = ts.get(lo).copied().unwrap_or(start + 4.0);
    let prog = if end > start {
        ((pos - start) / (end - start)).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let mut text = xs[lo - 1].clone();
    if text.chars().count() > 60 {
        text = text.chars().take(60).collect();
    }
    (text, prog)
}

/// 桌面歌词（画中画）的心跳：120ms 一帧驱动句内进度跑马灯。
/// 只在开关打开时才真正走到 IPC。
#[cfg(target_os = "ios")]
pub fn spawn_pip_ticker() {
    std::thread::spawn(|| loop {
        std::thread::sleep(std::time::Duration::from_millis(120));
        if !crate::lyrics_pip::on() {
            continue;
        }
        let Some(app) = APP.get() else { continue };
        let Some(p) = app.try_state::<Player>() else { continue };
        /*
         * state_lite 的时长：画中画窗口上那颗键是「播放/暂停」还是「停止」由
         * timeRangeForPlayback 的时长决定——正无穷（直播语义）= 停止键。
         */
        let (_, playing, pos, dur) = p.state_lite();
        let (line, prog) = line_progress_at(pos);
        crate::lyrics_pip::update(&line, prog, playing, dur);
    });
}

/* ------------------------------------------------------------------ */
/* 系统「正在播放」卡状态对账                                          */
/* ------------------------------------------------------------------ */

/// 灵动岛（Live Activity）心跳：500ms 一帧，比画中画慢——胶囊上没有逐字
/// 跑马灯，进度条不用那么密。开关打开才走到 IPC。
///
/// 歌名 / 歌手以系统卡那份为准（`smtc::last_meta`：card_for / smtc_update
/// 都从那里过）。没有曲目（idx<0）时推 playing=false，Swift 侧宽限后
/// end 掉 activity。
#[cfg(target_os = "ios")]
pub fn spawn_island_ticker() {
    std::thread::spawn(|| loop {
        std::thread::sleep(std::time::Duration::from_millis(500));
        if !crate::island::on() {
            continue;
        }
        let Some(app) = APP.get() else { continue };
        let Some(p) = app.try_state::<Player>() else { continue };
        let (idx, playing, pos, dur) = p.state_lite();
        if idx < 0 {
            crate::island::update("", "", pos, false, dur, &[]);
            continue;
        }
        let (title, artist) = crate::smtc::last_meta();

        /*
         * 封面：系统卡那份 cover（网址→coverart 落盘文件）只在**换歌**时读一次
         * 字节过 FFI，其余心跳传空切片（Swift 沿用上一张）。每 500ms 拖几百 KB
         * 过 dlsym 纯属浪费，而且 ContentState 塞大图也吃 update 配额。
         */
        static LAST_ART: std::sync::Mutex<(String, Vec<u8>, u8)> =
            std::sync::Mutex::new((String::new(), Vec::new(), 0));
        let cover = crate::smtc::last_cover();
        let mut art: Vec<u8> = Vec::new();
        let (fresh, empty, tries) = match LAST_ART.lock() {
            Ok(g) => (g.0 != cover, g.1.is_empty(), g.2),
            Err(_) => (false, true, 8),
        };
        /*
         * 重读条件除了「换歌」，还要包括「上一轮没读到图」：
         * 封面常常只有一个网址，落盘是 `smtc::apply` 那条后台预取干的活儿，
         * 换歌那一刻文件往往还没写下来。只认换歌的话这张图就永远不补了
         * ——2026-11-28 用户报「灵动岛上没有歌曲封面图片」就是这么来的。
         * 最多重试 8 轮（4 秒），别为一个坏链接每 500ms 读一次盘。
         */
        if !cover.is_empty() && (fresh || (empty && tries < 8)) {
            let local = if cover.contains("://") {
                crate::coverart::lookup(&cover).map(|c| c.path)
            } else {
                Some(cover.clone())
            };
            if let Some(path) = local {
                if let Ok(bytes) = std::fs::read(&path) {
                    if !bytes.is_empty() && bytes.len() < 4 * 1024 * 1024 {
                        art = bytes;
                    }
                }
            }
            if let Ok(mut g) = LAST_ART.lock() {
                g.0 = cover.clone();
                if !art.is_empty() {
                    g.1 = art.clone();
                    g.2 = 0;
                } else if fresh {
                    /* 换歌第一轮没读到：先把上一首的图清掉，别让它挂在岛上 */
                    g.1.clear();
                    g.2 = 1;
                } else {
                    g.2 = tries.saturating_add(1);
                }
            }
        }
        crate::island::update(&title, &artist, pos, playing, dur, &art);
    });
}

/// 原生发现「暂停了 / 歌到底了」就直接刷新系统卡。
///
/// 换歌那一步由 `player::card_for` 推过，这里只管播放态和时长变化：
/// `Cmd::Stop`、曲终接不上、系统中断这些只改 playing 标志的路径，不刷新
/// 锁屏就会一直画着「在播 + 进度条走到头」。
#[cfg(target_os = "ios")]
pub fn spawn_state_ticker() {
    std::thread::spawn(|| {
        let mut last_playing = false;
        let mut last_dur = -1.0f64;
        loop {
            std::thread::sleep(std::time::Duration::from_millis(700));
            let Some(app) = APP.get() else { continue };
            let Some(p) = app.try_state::<Player>() else { continue };
            let (idx, playing, pos, dur) = p.state_lite();
            if idx < 0 {
                last_playing = false;
                last_dur = -1.0;
                continue;
            }
            if playing == last_playing && (dur - last_dur).abs() <= 0.5 {
                continue;
            }
            last_playing = playing;
            last_dur = dur;
            crate::smtc::refresh_state(playing, pos.max(0.0), dur);
        }
    });
}

/* ------------------------------------------------------------------ */
/* 画中画按钮 → 播放器                                                 */
/* ------------------------------------------------------------------ */

/// 处理从 Swift 侧（画中画窗口）发来的命令。
///
/// 播放/暂停直接在 Rust 侧执行（和托盘同一套路数，不依赖前端在跑）；
/// 上一首/下一首要队列，只能发事件让前端做。
#[cfg(target_os = "ios")]
fn handle_remote_command(cmd: &str) {
    use tauri::Emitter;

    let Some(app) = APP.get() else { return };

    /*
     * 收画中画窗开始（Swift 在停窗之前发过来，按 × / 回 App / 关开关都会发）。
     * 立窗之后，系统补发的 playpause / prev / next 一律作废——见
     * `mark_pip_closing` 的注释。
     */
    if cmd == "pipclosing" {
        mark_pip_closing(2_500);
        crate::append_log(app, "pip.closing -> system cmd muted 2.5s");
        return;
    }
    if matches!(cmd, "playpause" | "prev" | "next") && pip_closing() {
        crate::append_log(app, &format!("pip.cmd {cmd} ignored (closing PiP)"));
        return;
    }

    match cmd {
        "playpause" => toggle_playback(app),
        "prev" | "next" => {
            let _ = app.emit(
                "hotkey://action",
                serde_json::json!({ "id": cmd, "source": "pip" }),
            );
        }
        /* 用户在画中画窗口按了 ×：通知前端把开关拨回关。 */
        "pipclosed" => {
            let _ = app.emit("pip://state", serde_json::json!({ "on": false }));
        }
        /*
         * 用户点了画中画上的「回到 App」：Swift 侧先发这一条，再把窗口放大回去。
         * 前端收到就把播放页打开——放大动画的落点于是是播放页本身，而不是
         * 离开时停着的那一页（2026-11-28 用户：「直接放大到应用播放界面」）。
         */
        "restore" => {
            let _ = app.emit("pip://restore", serde_json::json!({}));
            crate::append_log(app, "pip.restore -> player page");
        }
        other => {
            crate::append_log(app, &format!("pip.cmd unknown {other}"));
        }
    }
}

/// 应用内改了播放态（播放页那颗键、画中画、定时关闭）之后，把系统
/// 「正在播放」卡（锁屏 / 通知中心 / 灵动岛是同一张）**立刻**按引擎真值重推。
///
/// 为什么不能等对账：卡片本来就靠两条兜底——700ms 的 `spawn_state_ticker`
/// 和 250ms 循环里「连续三拍不一致」的补偿（≈750ms）。用户在 App 里按暂停，
/// 这两条都要一拍才动，而 iOS 上 `Cmd::Pause` 还要等音频线程淡出才把
/// `playing` 翻过来，很容易落在「已经推过、但推的是旧值」的缝里：岛上/锁屏
/// 那颗键停在 ⏸ 不动（2026-11-29 用户实测）。
///
/// 这里在命令发出后 300ms / 900ms 各取一次真值重推：既快，又能在淡出与
/// 取链失败（resume 没起来）这类异步结果上自愈。
#[cfg(target_os = "ios")]
pub fn push_card_truth(app: &AppHandle, why: &'static str) {
    let h = app.clone();
    std::thread::spawn(move || {
        for ms in [300u64, 900] {
            std::thread::sleep(std::time::Duration::from_millis(ms));
            let Some(p) = h.try_state::<Player>() else { return };
            let (_, playing, pos, dur) = p.state_lite();
            crate::player::log(&format!("smtc.sync {why} -> playing={playing}"));
            crate::smtc::refresh_state(playing, pos, dur);
        }
    });
}

/// 非 iOS：系统媒体卡不在这条链上（Windows 由前端推 SMTC，安卓由服务端自绘）。
#[cfg(not(target_os = "ios"))]
pub fn push_card_truth(_app: &AppHandle, _why: &str) {}

#[cfg(target_os = "ios")]
fn toggle_playback(app: &AppHandle) {
    let Some(p) = app.try_state::<Player>() else { return };
    let (_, playing, _, _) = p.state_lite();
    if !p.has_track() {
        crate::append_log(app, "pip.playpause ignored: no track");
        return;
    }
    if playing {
        p.pause();
    } else {
        p.resume();
    }
    crate::append_log(
        app,
        &format!("pip.playpause -> {} (was {})", if playing { "pause" } else { "resume" }, playing),
    );
    push_card_truth(app, "pip");
}

/// Swift 侧画中画用 dlsym 找这个 C 入口（`@_silgen_name` 会导致链接失败）。
#[cfg(target_os = "ios")]
#[no_mangle]
pub extern "C" fn shuyin_remote_command(cmd: *const std::ffi::c_char) {
    if cmd.is_null() {
        return;
    }
    let text = unsafe { std::ffi::CStr::from_ptr(cmd) }.to_string_lossy().to_string();
    handle_remote_command(&text);
}

/* ------------------------------------------------------------------ */
/* 与 Swift 的接线（dlsym）                                            */
/* ------------------------------------------------------------------ */

#[cfg(target_os = "ios")]
mod ffi {
    use std::ffi::{c_char, c_void, CString};

    extern "C" {
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    }

    const RTLD_DEFAULT: *mut c_void = -2isize as *mut c_void;

    fn lookup(name: &str) -> *mut c_void {
        let Ok(c) = CString::new(name) else { return std::ptr::null_mut() };
        unsafe { dlsym(RTLD_DEFAULT, c.as_ptr()) }
    }

    /// 启动即申请通知授权（Swift `shuyin_notif_bootstrap`）。
    pub fn notif_bootstrap() {
        type Fn = unsafe extern "C" fn();
        let p = lookup("shuyin_notif_bootstrap");
        if p.is_null() {
            crate::player::log("media dlsym notif_bootstrap: symbol NULL");
            return;
        }
        let f: Fn = unsafe { std::mem::transmute(p) };
        unsafe { f() }
    }
}
