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

mod lyric_script;
pub use lyric_script::LyricScript;

#[cfg(target_os = "ios")]
static LYRIC_SCRIPT: std::sync::Mutex<LyricScript> =
    std::sync::Mutex::new(LyricScript::Simplified);

#[cfg(target_os = "ios")]
fn display_lyrics(lines: &mut [String]) {
    let script = LYRIC_SCRIPT.lock().map(|s| *s).unwrap_or_default();
    script.apply(lines);
}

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
        /* 安静版：收画中画窗触发的会话补激活，别人在出声时别抢（2026-12-13） */
        crate::smtc::ensure_session_if_quiet();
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

/// 表里这份词**属于哪首歌**（歌名, 歌手）；`None` = 表是空的 / 来源不明。
///
/// 用户 2026-12-05 截图报的：锁屏卡上第二行是《鬼话连篇 - 小梁的》，第一行却
/// 还是上一首的词。原因是后台自动接歌走的是原生（前端 JS 冻着，推不了新表），
/// `card_for_parts` 只换了歌名，`LYRICS` 里那份时间轴原封不动——于是拿**上一首**
/// 的时间表按新歌的秒数取句，取出来的当然不是这一首。
/// 有了这个归属键，换歌时就知道该换表 / 清表 / 去拉一份。
#[cfg(target_os = "ios")]
static LYRIC_FOR: std::sync::Mutex<Option<(String, String)>> = std::sync::Mutex::new(None);

/// 听过的词留着（key = 歌名 + 歌手）。
///
/// 单曲循环、整张专辑来回听、锁屏自动接回上一首——这些场景不该再等一次网络。
/// 几十首歌也就几十 KB。
#[cfg(target_os = "ios")]
static LYRIC_CACHE: OnceLock<
    std::sync::Mutex<std::collections::HashMap<(String, String), (Vec<f64>, Vec<String>)>>,
> = OnceLock::new();

/// 已经替哪几首找过词（找不到就别**当场**反复打接口）。
///
/// 值 = 上次尝试的时刻。以前是无限期拉黑：断网那一刻试过一次，这首歌这个
/// 会话就永远没词了——而网络回来之后 lrclib 其实是能给的（2026-12-09 用户：
/// 「有的时候歌词推不过去」）。
#[cfg(target_os = "ios")]
static LYRIC_TRIED: OnceLock<
    std::sync::Mutex<std::collections::HashMap<(String, String), std::time::Instant>>,
> = OnceLock::new();

/// 一次失败之后隔多久才允许再问 lrclib。
///
/// 10 分钟：比「网络抖一下就过去」长得多（不至于每切一次歌就打一次接口），
/// 又比一首歌通常的长度短（一直听同一首时，网回来了还有机会补上词）。
#[cfg(target_os = "ios")]
const LYRIC_RETRY_AFTER: std::time::Duration = std::time::Duration::from_secs(600);

/// 立刻按当前播放态把系统卡摆一次（词变了 / 表清了之后用）。
///
/// 心跳平时 250ms 会发现「换句了」自己推，但有两条会挡住：刚换歌
/// （`smtc::card_pending`）和暂停保活（`card_held`）。用户恰恰是在
/// 「打开播放页看到词」或「刚切歌」那一秒返回锁屏——卡上没有这一下，
/// 看起来就是「歌词推不过去」。
#[cfg(target_os = "ios")]
fn bump_card_now() {
    let Some(app) = APP.get() else { return };
    let Some(p) = app.try_state::<Player>() else { return };
    let (_, playing, pos, d) = p.state_lite();
    if d <= 0.0 {
        return;
    }
    if playing {
        crate::smtc::refresh_position(pos, d);
    } else {
        crate::smtc::refresh_idle(pos, d);
    }
}

/// 一条歌词。字段与安卓 `lyric_timeline` 那条命令一致（`t` 秒 / `x` 文本）。
#[derive(serde::Deserialize)]
pub struct LyricLine {
    #[serde(default)]
    pub t: f64,
    #[serde(default)]
    pub x: String,
    /// 仅当前端改过字形时附带。后台再次接回同一首歌时从原文开始。
    #[serde(default)]
    pub original: Option<String>,
}

/// 前端把整首歌词的时间轴交过来（换歌时还会先发一条空表清场）。
///
/// `title` / `artist` 是这份词**属于哪首**——必须带。前端在后台会被冻住，
/// 锁屏自动接歌时没人再推表，原生只能靠这个归属键判断「表还是不是这首的」。
#[tauri::command]
pub fn lyric_timeline(
    lines: Vec<LyricLine>,
    title: Option<String>,
    artist: Option<String>,
    script: Option<LyricScript>,
) {
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (lines, title, artist, script);
    }
    #[cfg(target_os = "ios")]
    {
        if let Some(mode) = script {
            if let Ok(mut current) = LYRIC_SCRIPT.lock() {
                *current = mode;
            }
        }
        let mut ts = Vec::with_capacity(lines.len());
        let mut xs = Vec::with_capacity(lines.len());
        let mut originals = Vec::with_capacity(lines.len());
        for l in lines {
            if l.x.is_empty() {
                continue;
            }
            ts.push(l.t);
            originals.push(l.original.unwrap_or_else(|| l.x.clone()));
            xs.push(l.x);
        }
        if ts.is_empty() {
            /*
             * 空表 = 「这首没有可用的词」或「正在拉」。
             * 归属一并清掉：接下来换到哪一首，`bind_lyrics` 都会重新判断一次
             * （清场是切歌第一步，这时候还不知道新歌有没有词）。
             */
            if let Ok(mut g) = LYRICS.lock() {
                *g = (Vec::new(), Vec::new());
            }
            if let Ok(mut g) = LYRIC_FOR.lock() {
                *g = None;
            }
            /* 卡上那一行歌词已经不属于任何一首了：立刻退回「歌名 - 歌手」 */
            bump_card_now();
            return;
        }
        if let Ok(mut g) = LYRICS.lock() {
            *g = (ts.clone(), xs);
        }
        if let (Some(t), Some(a)) = (title, artist) {
            let key = (t.trim().to_string(), a.trim().to_string());
            if let Ok(mut g) = LYRIC_FOR.lock() {
                *g = Some(key.clone());
            }
            if let Ok(mut c) = LYRIC_CACHE.get_or_init(Default::default).lock() {
                /* 一首歌的词就几 KB，整库全留也不心疼；真有超大歌单再考虑设上限 */
                c.insert(key, (ts, originals));
            }
            /*
             * 留痕：卡上歌词「推不过去」时，这行和 `lyrics: bind miss` 一对照
             * 就能看出是「前端根本没推」还是「推了但归到别的名字下」。
             */
            if let Some(app) = APP.get() {
                crate::append_log(
                    app,
                    &format!("lyrics: push \"{}\"/\"{}\"", t.trim(), a.trim()),
                );
            }
            bump_card_now();
        }
    }
}

/// 前端把**接下来几首**的歌词时间轴预先递过来。
///
/// 为什么要单独一条命令：后台自动接歌时前端 JS 冻着，推不了「当前那首」的表；
/// 原生手里没有词就只能退回「歌名 - 歌手」（用户 2026-12-05 实报：「后台自动
/// 切歌时，灵动岛的歌词推送不过去，就只会显示歌名和歌手」）。
///
/// 这批词按「歌名 + 歌手」存进缓存，原生接歌推卡时 `bind_lyrics` 直接命中，
/// 卡上第一行就是这一句词。
///
/// **和 `lyric_timeline` 分开递**：预告表（直链）是后台续播的命脉，歌词晚一步
/// 到不影响出声；晚很多步才影响卡上有没有词。合成一条会让取链等歌词。
#[derive(serde::Deserialize)]
pub struct LyricPrefetchItem {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub lines: Vec<LyricLine>,
}

/// 前端递来的「接下来几首的词」（见 [`LyricPrefetchItem`]）。
#[tauri::command]
pub fn lyric_prefetch(items: Vec<LyricPrefetchItem>) {
    #[cfg(not(target_os = "ios"))]
    {
        let _ = items;
    }
    #[cfg(target_os = "ios")]
    {
        let total = items.len();
        let mut names: Vec<String> = Vec::with_capacity(total);
        for it in items {
            let mut ts = Vec::with_capacity(it.lines.len());
            let mut xs = Vec::with_capacity(it.lines.len());
            for l in it.lines {
                /* 负时间是「纯文本歌词」的行号（见 core 的 plainLyricLines），
                   那种没有时间轴，喂给锁屏卡只会按秒数乱取句 */
                if l.x.is_empty() || l.t < 0.0 {
                    continue;
                }
                ts.push(l.t);
                xs.push(l.x);
            }
            if ts.is_empty() {
                continue;
            }
            let key = (it.title.trim().to_string(), it.artist.trim().to_string());
            names.push(key.0.clone());
            if let Ok(mut c) = LYRIC_CACHE.get_or_init(Default::default).lock() {
                c.insert(key, (ts, xs));
            }
        }
        /*
         * 留痕：锁屏歌词「推不过去」时，第一件要分清的事就是
         * 「原生手里到底有没有这首的词」。
         *
         * `n_in` / `n_sync` 分开打：递来 12 首、其中 8 首只有纯文本（没有
         * 时间轴，喂给卡只会从头到尾显示同一行）时，`n_sync` 会明显小于
         * `n_in` —— 那是**上游**取词的问题，不是递送的问题。
         * 后面的歌名清单和 `bind miss` 那行一对照，还能看出名字写法是否对得上。
         */
        if let Some(app) = APP.get() {
            crate::append_log(
                app,
                &format!(
                    "lyrics: prefetch n_in={total} n_sync={} [{}]",
                    names.len(),
                    names.join(" / ")
                ),
            );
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

/// 锁屏卡「当前句」的提前量（秒）。
///
/// 用户 2026-12-05：锁屏听一段时间后，卡上歌词比歌声慢半拍，回 App 里就对得上。
/// 延迟由几段叠起来：真正出声 → 引擎位置跨过句首 → 250ms 对表一拍 → 系统卡
/// 更新 + 它自己的淡入过渡。每段都不大，肉眼看到的就是「慢一句」。
///
/// 提前 0.4 秒（一句 3~5 秒的十分之一）把体感拉回来。KTV 字幕本来就习惯
/// 略早于声音：早一点不刺眼，晚了就明显对不上。**只作用于锁屏卡**，
/// 画中画那条逐字染色（见 `line_progress_at`）不加，早了那颗字会抢跑。
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
const LYRIC_LEAD: f64 = 0.4;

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
    match line_index(ts, pos + LYRIC_LEAD) {
        /* 第一句之前（前奏）：没有正在唱的词，但布局不动（见 LYRIC_INTRO） */
        i if i < 0 => (LYRIC_INTRO, String::new()),
        i => (i, xs[i as usize].clone()),
    }
}

#[cfg(not(target_os = "ios"))]
pub fn line_now(_pos: f64) -> (i64, String) {
    (LYRIC_NONE, String::new())
}

/* ------------------------------------------------------------------ */
/* 换歌：把词对到这首歌上（含原生兜底拉取）                            */
/* ------------------------------------------------------------------ */

/// 只按歌名兜底：命中**唯一**才认，两条同名就返回 `None`。
///
/// 用途见 [`bind_lyrics`] 的第 2.5 步：两边 key 里的歌手常常对不上（前端存
/// `track.artist`，可能是「A / B」；原生接歌拿到链里那条，可能只有主唱），
/// 歌名一致本质就是同一首。
///
/// 抽成纯函数是因为「唯一才认」这一条最容易写错——多认一条就会把《后来》
/// 的另一个版本配上去，卡上出现一首歌配错歌词。非 iOS 平台只有单测会调它。
#[cfg_attr(not(any(test, target_os = "ios")), allow(dead_code))]
pub(crate) fn pick_by_title<'a, V>(
    items: impl Iterator<Item = (&'a (String, String), &'a V)>,
    title: &str,
) -> Option<&'a V> {
    let mut found: Option<&'a V> = None;
    for ((t, _), v) in items {
        if t != title {
            continue;
        }
        if found.is_some() {
            return None;
        }
        found = Some(v);
    }
    found
}

/* ------------------------------------------------------------------ */
/* 「搜出来的这条到底是不是这首歌」——名字层面的判据                    */
/* ------------------------------------------------------------------ */

/// 归一化歌名：**去掉括号里的版本说明**，再去标点空白、转小写。
///
/// 逐字对应前端 `titleMatch.ts` 的 `coreTitle`。两边必须同一套规则：
/// 前端判「能播」、原生判「能挂词」，规则不一致就会出现「歌能放但词全错」。
///
/// 用 `char::is_alphanumeric` 而不是 ASCII 判断：汉字、假名、假名长音都算名字的
/// 一部分，删掉就只剩空串了。
#[cfg_attr(not(any(test, target_os = "ios")), allow(dead_code))]
pub(crate) fn core_title(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut depth = 0i32;
    for c in s.chars() {
        match c {
            '（' | '(' | '【' | '[' => {
                depth += 1;
                continue;
            }
            '）' | ')' | '】' | ']' => {
                if depth > 0 {
                    depth -= 1;
                }
                continue;
            }
            _ => {}
        }
        if depth > 0 || !c.is_alphanumeric() {
            continue;
        }
        out.extend(c.to_lowercase());
    }
    out
}

/// 两边歌名是不是**明显不是同一首**（归一化后要求互相包含）。
///
/// 任一边拿不到名字（空 / 只有一两个字）时一律返回 false——不知道就当同一首，
/// 不能因为搜出来的名字短就把好好的歌判死。
#[cfg_attr(not(any(test, target_os = "ios")), allow(dead_code))]
pub(crate) fn title_mismatch(a: &str, b: &str) -> bool {
    let x = core_title(a);
    let y = core_title(b);
    if x.chars().count() < 2 || y.chars().count() < 2 {
        return false;
    }
    !x.contains(y.as_str()) && !y.contains(x.as_str())
}

/// 版本强标记：编曲方式 / 演出形式被换掉的那几类。
///
/// 弱标记（重制版 / 女声版 / 钢琴版）故意不收：大量文件的标签里随手写着「钢琴版」
/// 而其实是原版，按它判会把正常歌杀掉。代价不对等——少认一个词只是卡上退回
/// 歌名，认错一版却是整首歌的歌词全错位。
#[cfg_attr(not(any(test, target_os = "ios")), allow(dead_code))]
const HARD_MARKS: &[&str] = &[
    "dj", "remix", "instrumental", "live", "伴奏", "纯音乐", "纯享", "混音", "现场",
    "演唱会", "咚鼓", "慢摇",
];

/// 英文短标记必须卡字母边界，否则 `Adjust` / `Alive` 会被当成 DJ / Live 版。
#[cfg_attr(not(any(test, target_os = "ios")), allow(dead_code))]
fn has_mark(low: &str, m: &str) -> bool {
    if !m.chars().all(|c| c.is_ascii_alphabetic()) {
        return low.contains(m);
    }
    let bytes = low.as_bytes();
    let mut from = 0usize;
    while let Some(pos) = low[from..].find(m) {
        let at = from + pos;
        let before_ok = at == 0 || !bytes[at - 1].is_ascii_alphabetic();
        let after = at + m.len();
        let after_ok = after >= bytes.len() || !bytes[after].is_ascii_alphabetic();
        if before_ok && after_ok {
            return true;
        }
        from = at + m.len().max(1);
        if from >= low.len() {
            break;
        }
    }
    false
}

#[cfg_attr(not(any(test, target_os = "ios")), allow(dead_code))]
fn marks(s: &str) -> Vec<&'static str> {
    let low = s.to_lowercase();
    HARD_MARKS
        .iter()
        .copied()
        .filter(|m| has_mark(&low, m))
        .collect()
}

/// 两个歌名指向的是不是**同一个版本**（false = 冲突，不能用这份词）。
///
/// 和前端 `versionMismatch` 同一条规则：两边标记系族不重合就是另一首歌；
/// 只有一边有标记也算冲突（期望原版却拿到 DJ 版，正是最常撞上的那个坑）。
#[cfg_attr(not(any(test, target_os = "ios")), allow(dead_code))]
pub(crate) fn version_conflict(a: &str, b: &str) -> bool {
    let ta = marks(a);
    let tb = marks(b);
    if ta.is_empty() && tb.is_empty() {
        return false;
    }
    if ta.is_empty() || tb.is_empty() {
        return true;
    }
    !ta.iter().any(|x| tb.contains(x))
}

/// 歌手对不对得上：拆开的一方任一名字与另一方互相包含即可。
///
/// 两边写法差异极大（「A / B」/「A、B」/ 只写主唱），所以只做包含，不做相似度。
#[cfg_attr(not(any(test, target_os = "ios")), allow(dead_code))]
fn artist_hit(want: &str, got: &[&str]) -> bool {
    let w = want.to_lowercase();
    if w.is_empty() {
        return false;
    }
    got.iter().any(|g| {
        let g = g.to_lowercase();
        !g.is_empty() && (w.contains(g.as_str()) || g.contains(w.as_str()))
    })
}

/// 前端落在缓存目录里的那份词（`rememberLyric` 写的 `lrc_<hash>.lrc`）。
///
/// 只有**带时间轴**的才算数：锁屏卡是按秒数取句的，纯文本歌词喂进去只会
/// 从头到尾显示同一行，还不如退回「歌名 - 歌手」。
#[cfg(target_os = "ios")]
fn read_cached_lyric(track_id: &str) -> Option<(Vec<f64>, Vec<String>)> {
    if track_id.trim().is_empty() {
        return None;
    }
    let app = APP.get()?;
    let p = crate::lyric_cache_path(app, track_id);
    let text = std::fs::read_to_string(&p).ok()?;
    let (ts, xs) = parse_lrc(&text);
    if ts.is_empty() {
        return None;
    }
    crate::append_log(
        app,
        &format!("lyrics: disk hit id=\"{track_id}\" lines={}", ts.len()),
    );
    Some((ts, xs))
}

/// 换歌了：把表对到 `(title, artist)` 上。返回 true = 现在就有可用的词。
///
/// 四条路，按代价从低到高：
///   1. 表本来就是这首 → 不动（同一首重推卡、接歌失败回退都走这条）；
///   2. 内存缓存里有 → 直接换表（单曲循环、整张专辑来回听、前台预推过的）；
///   3. **磁盘上有**（`track_id` 非空）→ 读那一份（见 [`read_cached_lyric`]）；
///   4. 都没有 → **清表**，返回 false，调用方去拉一份。
///
/// 第 3 步是 2026-12-09 补的：后台连续放几个小时，前端 JS 冻着推不了表，
/// 原生只剩「自己问 lrclib」一条路——而 lrclib 对中文歌基本给不出时间轴
/// （那份 7.5 小时的日志里 183 次心跳有 86 次卡上是「没有词」，将近一半）。
/// 这些歌绝大多数**在前台播过**，前端早就把平台精确取到的词写在盘上了，
/// 原生按曲目 id 直接读就行，不需要网络、也不会猜错版本。
///
/// 第 4 步是关键：宁可卡上退回「歌名 - 歌手」，也绝不能拿上一首的时间表
/// 按新歌的秒数取句——那是用户 2026-12-05 截图报的「推的都不是这首歌的歌词」。
#[cfg(target_os = "ios")]
pub fn bind_lyrics(title: &str, artist: &str, track_id: &str) -> bool {
    let key = (title.trim().to_string(), artist.trim().to_string());
    /*
     * 快路径先看一眼，并且**立刻放锁**。
     *
     * 下面要读磁盘（一次文件 IO），按着一把全局锁做是坏习惯：`lyric_timeline`
     * 推表时也要这把锁，被一条磁盘读堵住不值得。所以判断和写回分两次拿锁。
     */
    match LYRIC_FOR.lock() {
        Ok(g) => {
            if g.as_ref() == Some(&key) {
                /*
                 * 表已经归这首了：有词就直接答。
                 *
                 * **空表不能直接答 false**：那可能是上一次 bind 时磁盘上还没有
                 * （前端那会儿正冻着），而现在前端落过盘了。继续往下走一遍，
                 * 代价只是一次内存查询（真读盘也只在缓存还没命中时发生）。
                 */
                if LYRICS.lock().map(|x| !x.0.is_empty()).unwrap_or(false) {
                    return true;
                }
            }
        }
        Err(_) => return false,
    }
    let cache = LYRIC_CACHE.get_or_init(Default::default);
    let hit = cache.lock().ok().and_then(|c| c.get(&key).cloned());
    /*
     * 内存没有就翻磁盘。
     *
     * 顺带把读到的那份塞回内存缓存：一首歌常常是「切走又切回来」，
     * 每次都读一遍盘没必要。
     */
    let hit = hit.or_else(|| {
        let got = read_cached_lyric(track_id)?;
        if let Ok(mut c) = cache.lock() {
            c.insert(key.clone(), got.clone());
        }
        Some(got)
    });
    /*
     * 最后一道兜底：**只按歌名对一次**，但要求命中唯一。
     *
     * 两边 key 里的歌手常常对不上——前端存的是 `track.artist`（可能是
     * 「A / B」），原生接歌拿到的是链里那条（可能只写了主唱，或者反过来）。
     * 歌名一致、歌手写法不同，本质还是同一首。
     *
     * 要求唯一是为了不把《后来》（两个版本）配错：缓存里歌名相同的有两条
     * 以上就认不出来，老老实实清表。
     */
    let hit = hit.or_else(|| {
        let c = cache.lock().ok()?;
        pick_by_title(c.iter(), &key.0).cloned()
    });
    let has = hit.is_some();
    let (ts, mut xs) = hit.unwrap_or_default();
    display_lyrics(&mut xs);
    if let Ok(mut g) = LYRICS.lock() {
        *g = (ts, xs);
    }
    if let Ok(mut g) = LYRIC_FOR.lock() {
        *g = Some(key);
    }
    if !has {
        /*
         * 一条都找不到：卡上要退回「歌名 - 歌手」了。把名字打出来，
         * 和 `lyrics: prefetch` 那行对照就能判断是没预推、还是两边名字写法不同。
         */
        if let Some(app) = APP.get() {
            let n = LYRIC_CACHE
                .get_or_init(Default::default)
                .lock()
                .map(|c| c.len())
                .unwrap_or(0);
            crate::append_log(
                app,
                &format!("lyrics: bind miss \"{title}\"/\"{artist}\" id=\"{track_id}\" cache={n}"),
            );
        }
    }
    has
}

/// 原生自己去找一份词——只给 iPhone：锁屏自动接歌时前端 JS 冻着，推不了表。
///
/// 三路，从「确定」到「猜」：
///   1. 曲目本来就是网易云的（`online:wy:<id>`）→ **按 id 精确取**，词一定属于
///      这首，取到就落盘（和前端 `lyricsFor` 的规则一致：只有精确词才进永久缓存）；
///   2. 别的平台 / 本地曲目 → 拿「歌名 + 歌手」在网易云搜一条，**歌名互含、
///      时长差 12%、版本标记不冲突**三道都过才认；模糊结果只本次会话用，不落盘
///      （时间轴可能是别的版本的，落了就永远自愈不了）；
///   3. 都不行 → lrclib（英文歌覆盖好，中文歌常常只有纯文本）。
///
/// 网易云排在最前，是因为它的中文歌同步词覆盖率最高：那份 7.5 小时的后台日志里
/// 183 次心跳有 86 次卡上没有词，而当时能问的只有 lrclib 一条路。
#[cfg(target_os = "ios")]
pub fn spawn_fetch_lyrics(title: String, artist: String, dur: f64, track_id: String) {
    std::thread::spawn(move || {
        let key = (title.trim().to_string(), artist.trim().to_string());
        /*
         * 同一首**不要当场反复问**，但也不是永远不问。
         *
         * 以前这里是个只进不出的集合：断网那一刻失败一次，这首歌整个会话
         * 就再也没有词了——网络早就回来了，卡上还是只有歌名歌手（2026-12-09
         * 用户报「有的时候歌词推不过去」）。
         *
         * 这里**先占位再拉**（避免同一首被并发起好几个线程），拉成功就把占位
         * 删掉——词已经进 `LYRIC_CACHE`，下次 `bind_lyrics` 直接命中，不再走网络。
         */
        let first = LYRIC_TRIED
            .get_or_init(Default::default)
            .lock()
            .map(|mut t| {
                let now = std::time::Instant::now();
                match t.get(&key) {
                    Some(at) if now.duration_since(*at) < LYRIC_RETRY_AFTER => false,
                    _ => {
                        t.insert(key.clone(), now);
                        true
                    }
                }
            })
            .unwrap_or(false);
        if !first {
            return;
        }
        let Some(found) = fetch_lyric(&key.0, &key.1, dur, &track_id) else {
            return;
        };
        if found.ts.is_empty() {
            return;
        }
        if let Ok(mut t) = LYRIC_TRIED.get_or_init(Default::default).lock() {
            t.remove(&key);
        }
        let mut xs = found.xs.clone();
        display_lyrics(&mut xs);
        /* 拉取或转换期间可能已经换歌了：只有表还归这首才落地 */
        let still = LYRIC_FOR
            .lock()
            .map(|g| g.as_ref() == Some(&key))
            .unwrap_or(false);
        if !still {
            return;
        }
        /*
         * **精确词顺手落盘**：下次后台接回这一首，`bind_lyrics` 直接读盘，
         * 断网也有词。模糊词不写——理由见函数注释。
         */
        let saved = if found.exact && !track_id.trim().is_empty() {
            save_cached_lyric(&track_id, &found.text)
        } else {
            false
        };
        if let Ok(mut g) = LYRICS.lock() {
            *g = (found.ts.clone(), xs);
        }
        if let Ok(mut c) = LYRIC_CACHE.get_or_init(Default::default).lock() {
            c.insert(key, (found.ts, found.xs));
        }
        if let Some(app) = APP.get() {
            crate::append_log(
                app,
                &format!(
                    "lyrics: fetched {} for \"{title}\" saved={saved}",
                    found.how
                ),
            );
        }
        bump_card_now();
    });
}

#[cfg(not(target_os = "ios"))]
pub fn bind_lyrics(_title: &str, _artist: &str, _track_id: &str) -> bool {
    true
}

#[cfg(not(target_os = "ios"))]
pub fn spawn_fetch_lyrics(_title: String, _artist: String, _dur: f64, _track_id: String) {}

/// 原生自己凑出来的一份词。
#[cfg(target_os = "ios")]
struct FoundLyric {
    ts: Vec<f64>,
    xs: Vec<String>,
    /// 取自**曲目自己的平台 id**（不是按名字猜的）。只有这种才准许落盘。
    exact: bool,
    /// LRC 原文（精确路径才有；模糊路径留空，不落盘也就用不上）。
    text: String,
    /// 日志标记：`wy:id` / `kg:id` / `kw:id` / `tx:id` / `wy:search` / `lrclib`。
    how: &'static str,
}

/// 兜底取词（见 [`spawn_fetch_lyrics`]）：
///   **曲目自己那家平台** → 网易云按名字搜 → lrclib。
#[cfg(target_os = "ios")]
fn fetch_lyric(
    title: &str,
    artist: &str,
    dur: f64,
    track_id: &str,
) -> Option<FoundLyric> {
    /*
     * 第一优先：**曲目自己那家平台的歌词接口**，按 id 直取。
     *
     * 这条最准：id 是当初出链时用的那个，词一定属于这首、时间轴也和同一份
     * 音频对齐，所以拿到就按精确算（准许落盘）。
     */
    if let Some((p, id)) = platform_track(track_id) {
        let got = match p {
            "wy" => fetch_wy_lyric(&id).map(|r| ("wy:id", r)),
            "kg" => fetch_kg_lyric(&id, dur).map(|r| ("kg:id", r)),
            "kw" => fetch_kw_lyric(&id).map(|r| ("kw:id", r)),
            "tx" => fetch_tx_lyric(&id).map(|r| ("tx:id", r)),
            _ => None,
        };
        if let Some((how, (ts, xs, text))) = got {
            return Some(FoundLyric { ts, xs, exact: true, text, how });
        }
    }
    if let Some((ts, xs)) = fetch_wy_search(title, artist, dur) {
        return Some(FoundLyric { ts, xs, exact: false, text: String::new(), how: "wy:search" });
    }
    let (ts, xs) = fetch_from_lrclib(title, artist, dur)?;
    Some(FoundLyric { ts, xs, exact: false, text: String::new(), how: "lrclib" })
}

/// `online:<平台>:<id>` → `(平台, id)`，只认四家有歌词接口的。
///
/// 网易云多一道数字校验（songId 就是数字）；另外三家是 hash / 数字 rid / songmid，
/// 形态各不相同，只要求非空——真打错了接口自己会回空，不会挂上别人的词。
#[cfg_attr(not(any(test, target_os = "ios")), allow(dead_code))]
pub(crate) fn platform_track(track_id: &str) -> Option<(&'static str, String)> {
    let t = track_id.trim();
    let rest = t.strip_prefix("online:")?;
    let (p, id) = rest.split_once(':')?;
    let id = id.trim();
    if id.is_empty() {
        return None;
    }
    match p {
        "wy" => wy_song_id(t).map(|id| ("wy", id)),
        "kg" => Some(("kg", id.to_string())),
        "kw" => Some(("kw", id.to_string())),
        "tx" => Some(("tx", id.to_string())),
        _ => None,
    }
}

/// `online:wy:186016` → `186016`。
///
/// 只认纯数字：网易云的 songId 就是数字，别的平台（`online:kg:xxxx`）一律不碰。
#[cfg_attr(not(any(test, target_os = "ios")), allow(dead_code))]
pub(crate) fn wy_song_id(track_id: &str) -> Option<String> {
    let rest = track_id.trim().strip_prefix("online:wy:")?;
    if rest.is_empty() || !rest.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(rest.to_string())
}

/// 桌面 Chrome UA：四家的接口都按「网页版」放行，换 UA 反而容易被拦。
#[cfg(target_os = "ios")]
const DESKTOP_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/// 只要 Referer 对得上的那三家（酷狗 / 酷我 / QQ）。
#[cfg(target_os = "ios")]
fn plain_headers(referer: &str) -> std::collections::HashMap<String, String> {
    let mut h = std::collections::HashMap::new();
    h.insert("referer".to_string(), referer.to_string());
    h.insert("user-agent".to_string(), DESKTOP_UA.to_string());
    h
}

/// 网易云接口要的三个头。
///
/// 前端 `wy.ts` 的注释写得很明白：这几个接口对 Referer / Cookie 敏感，
/// 「改 UA 或去掉 Cookie 会 403，不要优化」。
#[cfg(target_os = "ios")]
fn wy_headers() -> std::collections::HashMap<String, String> {
    let mut h = plain_headers("https://music.163.com/");
    h.insert("cookie".to_string(), "appver=8.9.70; os=pc;".to_string());
    h
}

/// JSON 里取字符串（酷狗把 `id` / `accesskey` 都放在字符串里）。
#[cfg(target_os = "ios")]
fn jstr(v: &serde_json::Value, k: &str) -> Option<String> {
    v.get(k)?.as_str().map(|s| s.to_string())
}

/// JSON 里取数字——**字符串形式的数字也认**。
///
/// 酷我的 `lrclist[].time` 是 `"30.94"` 这样的字符串，酷狗的 `duration` 是毫秒数，
/// 同一类字段各家写法不一致，统一在这里吞掉差异。
#[cfg(target_os = "ios")]
fn jnum(v: &serde_json::Value, k: &str) -> Option<f64> {
    let x = v.get(k)?;
    if let Some(n) = x.as_f64() {
        return Some(n);
    }
    x.as_str()?.trim().parse().ok()
}

/// 按 songId 精确取词 → `(时间轴, 文本, LRC 原文)`。
#[cfg(target_os = "ios")]
fn fetch_wy_lyric(id: &str) -> Option<(Vec<f64>, Vec<String>, String)> {
    let url = format!(
        "https://music.163.com/api/song/lyric?id={}&lv=1&kv=1&tv=-1",
        url_enc(id)
    );
    let r = crate::net::request("GET", &url, &wy_headers(), None, None, false, 8_000).ok()?;
    if r.status != 200 {
        return None;
    }
    let v: serde_json::Value = serde_json::from_str(&r.body).ok()?;
    let lrc = v.get("lrc")?.get("lyric")?.as_str()?.to_string();
    let (ts, xs) = parse_lrc(&lrc);
    if ts.is_empty() {
        return None;
    }
    Some((ts, xs, lrc))
}

/// 酷狗：两步（hash → 候选 id/accesskey → base64 LRC）。
///
/// 第一步是按**音频 hash** 查歌词库，所以天然对得上这一条音频；候选里可能挂着
/// 好几份（原版 / MV 剪辑 / 重制），按 `duration` 挑最接近本首的那份。
#[cfg(target_os = "ios")]
fn fetch_kg_lyric(hash: &str, dur: f64) -> Option<(Vec<f64>, Vec<String>, String)> {
    let h = plain_headers("https://www.kugou.com/");
    let u1 = format!(
        "https://krcs.kugou.com/search?ver=1&man=yes&client=mobi&keyword=&duration=&hash={}",
        url_enc(hash)
    );
    let r1 = crate::net::request("GET", &u1, &h, None, None, false, 8_000).ok()?;
    if r1.status != 200 {
        return None;
    }
    let v1: serde_json::Value = serde_json::from_str(&r1.body).ok()?;
    let cands = v1.get("candidates")?.as_array()?;
    let mut best: Option<(f64, String, String)> = None;
    for c in cands {
        let (Some(id), Some(ak)) = (jstr(c, "id"), jstr(c, "accesskey")) else {
            continue;
        };
        /* 候选里的 duration 是毫秒 */
        let d = jnum(c, "duration").unwrap_or(0.0) / 1000.0;
        let score = if dur > 0.0 && d > 0.0 { (d - dur).abs() } else { 0.0 };
        if best.as_ref().map(|b| score < b.0).unwrap_or(true) {
            best = Some((score, id, ak));
        }
    }
    let (_, id, ak) = best?;
    let u2 = format!(
        "https://lyrics.kugou.com/download?ver=1&client=pc&id={}&accesskey={}&fmt=lrc&charset=utf8",
        url_enc(&id),
        url_enc(&ak)
    );
    let r2 = crate::net::request("GET", &u2, &h, None, None, false, 8_000).ok()?;
    if r2.status != 200 {
        return None;
    }
    let v2: serde_json::Value = serde_json::from_str(&r2.body).ok()?;
    let raw = jstr(&v2, "content")?;
    /*
     * 整份 LRC 是 **base64**，直接当文本用会得到一堆乱码。
     * 请求里已经带了 `charset=utf8`，解出来就是 UTF-8。
     */
    let bytes = crate::net::b64_decode(&raw)?;
    let lrc = String::from_utf8_lossy(&bytes).replace("\r\n", "\n");
    let (ts, xs) = parse_lrc(&lrc);
    if ts.is_empty() {
        return None;
    }
    Some((ts, xs, lrc))
}

/// 酷我：`songinfoandlrc` 回的是**结构化行**（`{time, lineLyric}`），不是 LRC 文本。
///
/// 时间是字符串秒数，得自己拼成 `[mm:ss.xx]`。拼出来的文本同时就是落盘内容，
/// 所以格式必须能被 `parse_lrc` 原样读回（单测钉了）。
#[cfg(target_os = "ios")]
fn fetch_kw_lyric(rid: &str) -> Option<(Vec<f64>, Vec<String>, String)> {
    let h = plain_headers("https://www.kuwo.cn/");
    let url = format!(
        "https://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId={}",
        url_enc(rid)
    );
    let r = crate::net::request("GET", &url, &h, None, None, false, 8_000).ok()?;
    if r.status != 200 {
        return None;
    }
    let v: serde_json::Value = serde_json::from_str(&r.body).ok()?;
    let rows = v.get("data")?.get("lrclist")?.as_array()?;
    let mut lrc = String::new();
    for row in rows {
        let Some(t) = jnum(row, "time") else { continue };
        let x = jstr(row, "lineLyric").unwrap_or_default();
        /* 行内换行会把一行歌词拆成两行，压成空格 */
        let x = x.replace(['\r', '\n'], " ");
        lrc.push_str(&stamp(t));
        lrc.push_str(&x);
        lrc.push('\n');
    }
    let (ts, xs) = parse_lrc(&lrc);
    if ts.is_empty() {
        return None;
    }
    Some((ts, xs, lrc))
}

/// QQ：`fcg_query_lyric_new`，`nobase64=1` 时直接给 LRC 文本。
///
/// 前端那边要多带 `loginUin` / `g_tk`：这套参数在未登录时是 `0` / `5381`，
/// 少了会被判成非法来源。
#[cfg(target_os = "ios")]
fn fetch_tx_lyric(songmid: &str) -> Option<(Vec<f64>, Vec<String>, String)> {
    let h = plain_headers("https://y.qq.com/portal/player.html");
    let url = format!(
        "https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?format=json&nobase64=1\
         &songmid={}&g_tk=5381&loginUin=0&hostUin=0&inCharset=utf8&outCharset=utf-8\
         &notice=0&platform=yqq.json&needNewCode=0",
        url_enc(songmid)
    );
    let r = crate::net::request("GET", &url, &h, None, None, false, 8_000).ok()?;
    if r.status != 200 {
        return None;
    }
    let v: serde_json::Value = serde_json::from_str(&r.body).ok()?;
    let lrc = unescape_lrc(&jstr(&v, "lyric")?);
    let (ts, xs) = parse_lrc(&lrc);
    if ts.is_empty() {
        return None;
    }
    Some((ts, xs, lrc))
}

/// 按「歌名 + 歌手」在网易云搜一条，核对过才取词。
///
/// 判据和前端 `lyricElsewhere` 一模一样，少一条就会挂错版本：
///   · 歌名核心互含（`titleMismatch`）；
///   · 时长差不出 12%（音源转码差异兜 8 秒底）；
///   · 版本强标记不许冲突（DJ / 伴奏 / Live 之类，两边不一样就是另一首歌）。
#[cfg(target_os = "ios")]
fn fetch_wy_search(title: &str, artist: &str, dur: f64) -> Option<(Vec<f64>, Vec<String>)> {
    let kw = format!("{} {}", title.trim(), artist.trim());
    let kw = kw.trim();
    if kw.is_empty() {
        return None;
    }
    let url = format!(
        "https://music.163.com/api/search/get?s={}&type=1&limit=10&offset=0",
        url_enc(kw)
    );
    let r = crate::net::request("GET", &url, &wy_headers(), None, None, false, 8_000).ok()?;
    if r.status != 200 {
        return None;
    }
    let v: serde_json::Value = serde_json::from_str(&r.body).ok()?;
    let arr = v.get("result")?.get("songs")?.as_array()?;
    let mut best: Option<(i32, String)> = None;
    for it in arr {
        let name = it.get("name").and_then(|x| x.as_str()).unwrap_or("");
        if name.is_empty() || title_mismatch(title, name) {
            continue;
        }
        if version_conflict(title, name) {
            continue;
        }
        let d = it.get("duration").and_then(|x| x.as_f64()).unwrap_or(0.0) / 1000.0;
        let mut sc = 10;
        if dur > 0.0 && d > 0.0 {
            let tol = (dur * 0.12).max(8.0);
            let diff = (d - dur).abs();
            if diff > tol {
                continue;
            }
            /* 越接近本首的时长越可信：最多 +10 分 */
            sc += (10.0 * (1.0 - diff / tol)) as i32;
        }
        let names: Vec<&str> = it
            .get("artists")
            .and_then(|x| x.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.get("name").and_then(|n| n.as_str()))
                    .collect()
            })
            .unwrap_or_default();
        if artist_hit(artist, &names) {
            sc += 20;
        }
        let Some(id) = it.get("id").and_then(|x| x.as_i64()) else {
            continue;
        };
        if best.as_ref().map(|b| sc > b.0).unwrap_or(true) {
            best = Some((sc, id.to_string()));
        }
    }
    let (_, id) = best?;
    fetch_wy_lyric(&id).map(|(ts, xs, _)| (ts, xs))
}

/// 精确词落盘（写的就是前端 `rememberLyric` 那个 `lrc_<hash>.lrc`）。
#[cfg(target_os = "ios")]
fn save_cached_lyric(track_id: &str, text: &str) -> bool {
    if text.trim().is_empty() {
        return false;
    }
    let Some(app) = APP.get() else { return false };
    let p = crate::lyric_cache_path(app, track_id);
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    std::fs::write(&p, text).is_ok()
}

/// 从 lrclib 搜一首（按「时长最接近」挑，挑不到就取第一条有同步词的）。
#[cfg(target_os = "ios")]
fn fetch_from_lrclib(title: &str, artist: &str, dur: f64) -> Option<(Vec<f64>, Vec<String>)> {
    let url = format!(
        "https://lrclib.net/api/search?track_name={}&artist_name={}",
        url_enc(title),
        url_enc(artist)
    );
    let mut h = std::collections::HashMap::new();
    h.insert("user-agent".to_string(), "shuyin/1.0".to_string());
    let r = crate::net::request("GET", &url, &h, None, None, false, 8_000).ok()?;
    if r.status != 200 {
        return None;
    }
    let v: serde_json::Value = serde_json::from_str(&r.body).ok()?;
    let arr = v.as_array()?;
    let mut best: Option<(f64, &str)> = None;
    for it in arr {
        let Some(s) = it.get("syncedLyrics").and_then(|x| x.as_str()) else {
            continue;
        };
        if s.trim().is_empty() {
            continue;
        }
        let d = it.get("duration").and_then(|x| x.as_f64()).unwrap_or(0.0);
        let diff = if dur > 0.0 && d > 0.0 {
            (d - dur).abs()
        } else {
            0.0
        };
        if best.map(|b| diff < b.0).unwrap_or(true) {
            best = Some((diff, s));
        }
    }
    let (_, lrc) = best?;
    let (ts, xs) = parse_lrc(lrc);
    if ts.is_empty() {
        None
    } else {
        Some((ts, xs))
    }
}

/* ------------------------------------------------------------------ */
/* LRC 解析 / URL 编码（纯函数，开发机上也能跑单测）                    */
/* ------------------------------------------------------------------ */

/// 解析 LRC → `(秒, 文本)` 两条平行数组，按时间升序。
///
/// 只认 `[mm:ss.xx]`；`[ar:]` / `[ti:]` / `[offset:]` 这些元信息标签整行跳过。
/// 一行挂多个时间标签（副歌复用的写法）展开成多条。
#[cfg_attr(not(any(test, target_os = "ios")), allow(dead_code))]
pub(crate) fn parse_lrc(text: &str) -> (Vec<f64>, Vec<String>) {
    let mut rows: Vec<(f64, String)> = Vec::new();
    for raw in text.lines() {
        let mut rest = raw.trim();
        if rest.is_empty() {
            continue;
        }
        let mut stamps = Vec::new();
        while let Some(stripped) = rest.strip_prefix('[') {
            let Some(end) = stripped.find(']') else { break };
            let Some(sec) = parse_stamp(&stripped[..end]) else {
                break;
            };
            stamps.push(sec);
            rest = stripped[end + 1..].trim_start();
        }
        if stamps.is_empty() {
            continue;
        }
        // 前端的增强 LRC 缓存含逐字时刻。锁屏只显示整行，保留普通尖括号文本。
        let mut clean = String::new();
        while let Some((prefix, tail)) = rest.split_once('<') {
            clean.push_str(prefix);
            if let Some((tag, after)) = tail.split_once('>') {
                if parse_stamp(tag).is_some() {
                    rest = after;
                    continue;
                }
            }
            clean.push('<');
            rest = tail;
        }
        clean.push_str(rest);
        let body = clean.trim();
        if body.is_empty() {
            continue;
        }
        for t in stamps {
            rows.push((t, body.to_string()));
        }
    }
    rows.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    let mut ts = Vec::with_capacity(rows.len());
    let mut xs = Vec::with_capacity(rows.len());
    for (t, x) in rows {
        ts.push(t);
        xs.push(x);
    }
    (ts, xs)
}

/// `mm:ss.xx` → 秒。元信息标签（`ar:` / `ti:` 之类）返回 None。
#[cfg_attr(not(any(test, target_os = "ios")), allow(dead_code))]
fn parse_stamp(tag: &str) -> Option<f64> {
    let (m, s) = tag.split_once(':')?;
    let m: f64 = m.trim().parse().ok()?;
    let s: f64 = s.trim().parse().ok()?;
    /* 秒位超过 59.99 的不是时间标签（比如 `[length:03:21]` 的第三段） */
    if !(0.0..60.0).contains(&s) {
        return None;
    }
    Some(m * 60.0 + s)
}

/// 秒 → `[mm:ss.xx]`，和 [`parse_stamp`] 的读法一一对应。
///
/// 只给酷我用：它的接口回的是结构化行，落盘要拼成 LRC 原文，拼错格式就等于
/// 「下次前台读这份缓存时一句词都没有」。
#[cfg_attr(not(any(test, target_os = "ios")), allow(dead_code))]
pub(crate) fn stamp(sec: f64) -> String {
    let s = if sec.is_finite() && sec > 0.0 { sec } else { 0.0 };
    let m = (s / 60.0).floor();
    let rest = s - m * 60.0;
    /* 四舍五入到百分之一秒：rest 可能是 59.999，格式化会变 60.00，先夹一下 */
    let rest = (rest * 100.0).round() / 100.0;
    let (m, rest) = if rest >= 60.0 { (m + 1.0, 0.0) } else { (m, rest) };
    format!("[{:02}:{:05.2}]", m as i64, rest)
}

/// QQ 的 `lyric` 字段偶尔仍是 HTML 实体（`&#10;` 就是换行）。
///
/// 顺序有讲究：`&amp;` 必须**最后**解，否则 `&amp;lt;` 会被连带解成 `<`
/// （多解一层，歌词里的 `<` 就冒出来了）。
#[cfg_attr(not(any(test, target_os = "ios")), allow(dead_code))]
pub(crate) fn unescape_lrc(s: &str) -> String {
    s.replace("&#58;", ":")
        .replace("&#10;", "\n")
        .replace("&quot;", "\"")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

/// 查询串编码：中文歌名 / 空格 / `&` 都得转义，否则 lrclib 收到的是半截名字。
#[cfg_attr(not(any(test, target_os = "ios")), allow(dead_code))]
pub(crate) fn url_enc(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{
        artist_hit, core_title, line_index, parse_lrc, pick_by_title, platform_track,
        stamp, title_mismatch, unescape_lrc, url_enc, version_conflict, wy_song_id,
    };
    use std::collections::HashMap;

    /*
     * 缓存文件名必须和前端算出来的**逐位一致**。
     *
     * 原生按这个路径去读「前端落盘的歌词」，算错一位就等于「文件不存在」，
     * 卡上退回歌名歌手——而日志里只会看到「没有词」，看不出是算法不一致。
     * 下面四个值是用 node 跑 mediaCache.ts 里那段 `hash()` 得到的实测样本。
     */
    #[test]
    fn lyric_key_matches_frontend_hash() {
        assert_eq!(crate::lyric_key("online:wy:1234567"), "lrc_xnlpd2_h");
        assert_eq!(crate::lyric_key("online:tx:0039MnYb0qxYhV"), "lrc_adai7k_o");
        assert_eq!(crate::lyric_key("local:abc"), "lrc_17375gi_9");
        assert_eq!(crate::lyric_key(""), "lrc_ztntfp_0");
        /* 生成的名字里全是文件系统安全字符，`safe_key` 不该再改动它 */
        assert_eq!(
            crate::cache_name(&crate::lyric_key("online:wy:1234567"), ".lrc"),
            "lrc_xnlpd2_h.lrc"
        );
    }

    /*
     * 只按歌名兜底的时候，**同名两条就一个都不用**。
     *
     * 用错了的代价是「卡上这首歌配了另一个版本的词」，比没有词更刺眼；
     * 而歌名不同、歌手写法不同的那几种（「A / B」vs「A」）必须能命中。
     */
    #[test]
    fn title_fallback_needs_unique_match() {
        let one = "（一）".to_string();
        let two = "（二）".to_string();
        let mut m: HashMap<(String, String), String> = HashMap::new();
        m.insert(("后来".into(), "刘若英".into()), one.clone());
        let hit = pick_by_title(m.iter(), "后来").cloned();
        assert_eq!(hit.as_deref(), Some("（一）"), "歌手不参与匹配");

        m.insert(("后来".into(), "某翻唱".into()), two);
        assert!(pick_by_title(m.iter(), "后来").is_none(), "同名两条：不猜");
        assert!(pick_by_title(m.iter(), "没有这首").is_none());
    }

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

    /// LRC：常规行、多时间标签展开、元信息跳过、空行 / 纯文本行跳过。
    #[test]
    fn lrc_parses_tags() {
        let src = "[ar:某歌手]\n[ti:某歌]\n[00:12.50]第一句\n[00:18.00][01:02.00]副歌\n\n[00:25.5]第二句\n";
        let (ts, xs) = parse_lrc(src);
        assert_eq!(ts, vec![12.5, 18.0, 25.5, 62.0], "按时间升序，多标签展开");
        assert_eq!(xs, vec!["第一句", "副歌", "第二句", "副歌"]);
    }

    #[test]
    fn enhanced_lrc_keeps_only_display_text() {
        let (ts, xs) = parse_lrc("[00:01.00]<00:01.1>甲<00:01.5><00:02.0>乙<00:03.0> <live>");
        assert_eq!(ts, vec![1.0]);
        assert_eq!(xs, vec!["甲乙 <live>"]);
    }

    /// `[length:03:21]` 那种三段标签不能当成 03:21 的歌词。
    #[test]
    fn lrc_skips_non_time_tags() {
        let (ts, xs) = parse_lrc("[length:03:21]\n[00:01.00]词\n");
        assert_eq!(ts, vec![1.0]);
        assert_eq!(xs.len(), 1);
        assert!(parse_lrc("随便一段没有时间标签的文本").0.is_empty());
    }

    #[test]
    fn url_enc_escapes_chinese() {
        assert_eq!(url_enc("a b"), "a%20b");
        assert_eq!(url_enc("鬼话连篇"), "%E9%AC%BC%E8%AF%9D%E8%BF%9E%E7%AF%87");
        assert_eq!(url_enc("a&b"), "a%26b");
        assert_eq!(url_enc("A-Z_0.9~"), "A-Z_0.9~");
    }

    /// 曲目 id → 网易云 songId：只认 `online:wy:<纯数字>`。
    ///
    /// 判错的代价很具体：把酷狗的 `abc123` 当 songId 去打网易云，接口会回一首
    /// 完全不相干的歌（数字 id 空间是全局的），卡上就挂上别人的词了。
    #[test]
    fn wy_song_id_only_accepts_wy_numeric() {
        assert_eq!(wy_song_id("online:wy:186016").as_deref(), Some("186016"));
        assert_eq!(wy_song_id(" online:wy:186016 ").as_deref(), Some("186016"));
        assert!(wy_song_id("online:kg:abc123").is_none(), "别的平台不碰");
        assert!(wy_song_id("online:wy:").is_none());
        assert!(wy_song_id("online:wy:12a").is_none(), "songId 一定是数字");
        assert!(wy_song_id("local:abc").is_none());
    }

    /// 归一化要跟前端 `coreTitle` 一致：括号整段丢掉，标点空白丢掉，汉字留下。
    #[test]
    fn core_title_strips_brackets_and_punct() {
        assert_eq!(core_title("晴天 (Live)"), "晴天");
        assert_eq!(core_title("花海（DJ 阿若版）"), "花海");
        assert_eq!(core_title("Hello, World!"), "helloworld");
        assert_eq!(core_title("鬼话连篇 - 小梁的"), "鬼话连篇小梁的");
        /* 括号**外**的版本说明必须留着：判版本时靠它 */
        assert_eq!(core_title("晴天 现场版"), "晴天现场版");
    }

    /// 歌名层面「是不是同一首」。
    #[test]
    fn title_mismatch_only_for_different_songs() {
        assert!(!title_mismatch("晴天", "晴天 (Live)"), "括号里是版本，不是另一首");
        assert!(!title_mismatch("晴天", "晴天 (原唱 周杰伦)"));
        assert!(title_mismatch("孤勇者", "唯一"));
        assert!(!title_mismatch("", "晴天"), "一边没名字就不判");
    }

    /// 版本冲突：DJ / 伴奏 / Live 这类被换掉的版本不能互相顶替。
    #[test]
    fn version_conflict_catches_dj_and_live() {
        assert!(version_conflict("晴天", "晴天 (DJ版)"), "原版 vs DJ：冲突");
        assert!(version_conflict("晴天", "晴天 (Live)"), "单边硬标记：宁可没词");
        assert!(version_conflict("晴天 (Live)", "晴天 (DJ版)"), "Live vs DJ");
        assert!(!version_conflict("晴天", "晴天"), "都没有标记：放行");
        /* 英文标记必须卡边界，否则 Adjust / Alive 会被当 DJ / Live 版 */
        assert!(!version_conflict("Adjust", "Adjust"));
        assert!(!version_conflict("Alive", "Alive"));
    }

    /// 歌手比对只做包含：两边写法差得太多（「A / B」vs 只写主唱）。
    #[test]
    fn artist_hit_tolerates_slash_and_main_only() {
        assert!(artist_hit("周杰伦 / 费玉清", &["周杰伦"]), "只写主唱也算");
        assert!(artist_hit("周杰伦", &["周杰伦", "杨瑞代"]));
        assert!(!artist_hit("周杰伦", &["蔡依林"]));
        assert!(!artist_hit("", &["周杰伦"]), "没歌手就不猜");
    }

    /// `online:<平台>:<id>` 的解析：四家都会认，别的前缀一律不碰。
    #[test]
    fn platform_track_parses_all_four() {
        assert_eq!(
            platform_track("online:wy:186016"),
            Some(("wy", "186016".to_string()))
        );
        assert_eq!(
            platform_track("online:kg:B3A52A7A958BF0AED0EBFBA2E9A818B7").map(|x| x.0),
            Some("kg")
        );
        assert_eq!(
            platform_track("online:kw:440613").map(|x| x.1).as_deref(),
            Some("440613")
        );
        assert_eq!(
            platform_track("online:tx:0039MnYb0qxYhV").map(|x| x.1).as_deref(),
            Some("0039MnYb0qxYhV")
        );
        assert!(platform_track("online:wy:abc").is_none(), "网易云 id 必须是数字");
        assert!(platform_track("online:qq:123").is_none(), "不认识的平台不碰");
        assert!(platform_track("local:abc").is_none());
    }

    /// 秒 → `[mm:ss.xx]`，再读回来必须还是同一个数（酷我的落盘就靠这一对）。
    #[test]
    fn stamp_roundtrips_through_parse_lrc() {
        assert_eq!(stamp(0.0), "[00:00.00]");
        assert_eq!(stamp(65.5), "[01:05.50]");
        assert_eq!(stamp(269.79), "[04:29.79]");
        /* 59.999 会四舍五入成 60.00，必须进位到下一分钟 */
        assert_eq!(stamp(59.999), "[01:00.00]");
        let lrc = format!("{}第一句\n{}第二句\n", stamp(65.5), stamp(269.79));
        let (ts, xs) = parse_lrc(&lrc);
        assert_eq!(ts, vec![65.5, 269.79]);
        assert_eq!(xs, vec!["第一句", "第二句"]);
    }

    /// QQ 的 `lyric` 偶尔还带 HTML 实体。
    #[test]
    fn unescape_lrc_handles_qq_entities() {
        assert_eq!(
            unescape_lrc("[00&#58;01.00]词&#10;[00&#58;05.00]第二句"),
            "[00:01.00]词\n[00:05.00]第二句"
        );
        /* `&amp;lt;` 只解一层，不能一路变成 `<` */
        assert_eq!(unescape_lrc("A &amp;lt; B"), "A &lt; B");
        assert_eq!(unescape_lrc("A &amp; B"), "A & B");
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
            /* 这条路径以前不打日志，8140 的 `why=prev` 分不清是用户按的还是这里转发 */
            crate::append_log(app, &format!("pip.cmd {cmd} -> frontend"));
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
