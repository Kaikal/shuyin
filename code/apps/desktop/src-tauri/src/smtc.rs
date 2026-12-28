//! Windows 系统媒体控制（SMTC, System Media Transport Controls）。
//!
//! ## 为什么需要它
//!
//! 耳机上的播放键（有线三键线控、蓝牙耳机的 AVRCP 按键）在 Windows 里**不是普通按键**：
//! 系统把「播放/暂停」交给**当前活跃的媒体会话**，也就是 SMTC。谁注册了会话，按键就归谁，
//! 同时「音量浮层 / 锁屏 / 键盘媒体键」上也会显示这个会话的歌名。
//!
//! 之前用 `RegisterHotKey` 注册 `VK_MEDIA_PLAY_PAUSE` 是收不到的：媒体键不走热键表，
//! 注册往往还返回成功，于是表现为「自定义快捷键都能用，耳机按了没反应」。
//!
//! 桌面程序拿自己的 SMTC 实例只有一条路：`ISystemMediaTransportControlsInterop::GetForWindow`。
//! 这个接口 winrt 没有 C 头之外的 SDK 封装，所以下面的 vtable 是手写的（IID 取自
//! `SystemMediaTransportControlsInterop.h`，`ddb0472d-c911-4a1f-86d9-dc3d71a95f5a`）。
//!
//! ## 状态同步
//!
//! 前端在「换歌 / 播放状态变化」时调 `smtc_update`，系统浮层就能显示歌名与封面位。
//! 按键回发给前端的**仍然是 `hotkey://action`**，和自定义快捷键同一条派发链路——
//! 前端不用为媒体键写第二套逻辑。
//!
//! 所有 SMTC 调用都在主线程上做（`run_on_main_thread`）：这个对象不是 agile 的，
//! 从 tauri 的异步线程直接调会莫名失败。

use std::ffi::c_void;
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

#[cfg(target_os = "windows")]
use windows::core::{factory, GUID, HSTRING, Interface};
#[cfg(target_os = "windows")]
use windows::Foundation::TypedEventHandler;
#[cfg(target_os = "windows")]
use windows::Media::{
    MediaPlaybackStatus, MediaPlaybackType, SystemMediaTransportControls,
    SystemMediaTransportControlsButton, SystemMediaTransportControlsButtonPressedEventArgs,
};
#[cfg(target_os = "windows")]
use windows::Win32::Foundation::HWND;

/* ------------------------------------------------------------------ */
/* 手写的 interop 接口                                                  */
/* ------------------------------------------------------------------ */

#[cfg(target_os = "windows")]
const IID_INTEROP: GUID = GUID::from_u128(0xddb0472d_c911_4a1f_86d9_dc3d71a95f5a);

/*
 * 注意继承层级：WinRT 接口派生自 **IInspectable**，不是 IUnknown。
 * vtable 前面因此多出三个方法（GetIids / GetRuntimeClassName / GetTrustLevel），
 * `GetForWindow` 落在第 7 个槽位。少写这三个占位，调用会跳进 GetIids 里直接崩进程
 * （表现为窗口还没出来进程就没了，日志一句都没有）。
 */
#[cfg(target_os = "windows")]
#[repr(C)]
struct InteropVtbl {
    query_interface: unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> i32,
    add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    release: unsafe extern "system" fn(*mut c_void) -> u32,
    get_iids: unsafe extern "system" fn(*mut c_void, *mut u32, *mut *mut GUID) -> i32,
    get_runtime_class_name: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32,
    get_trust_level: unsafe extern "system" fn(*mut c_void, *mut i32) -> i32,
    /// `GetForWindow(HWND appWindow, REFIID riid, void** mediaTransportControl)`
    get_for_window:
        unsafe extern "system" fn(*mut c_void, HWND, *const GUID, *mut *mut c_void) -> i32,
}

/// COM 接口指针。
///
/// **必须是 `NonNull` 而不是裸指针**：`windows_core::factory()` 内部用
/// `Option<I>` 当 `RoGetActivationFactory` 的输出缓冲。裸指针没有 niche，
/// `Option<Interop>` 会变成 16 字节（payload + tag），而系统只写前 8 字节——
/// 结果 tag 被指针的低字节覆盖成「Some」，payload 才是空的。
/// 表现就是「工厂加载成功，一用就崩」，而且崩在 COM 调用里连 panic 日志都没有。
/// `NonNull` 有 null niche，`Option<Interop>` 回到 8 字节，布局与系统写入一致。
#[cfg(target_os = "windows")]
#[repr(transparent)]
struct Interop(std::ptr::NonNull<c_void>);

#[cfg(target_os = "windows")]
unsafe impl Interface for Interop {
    type Vtable = InteropVtbl;
    const IID: GUID = IID_INTEROP;
    /// 派生自 IInspectable，不是 IUnknown
    const UNKNOWN: bool = false;
}

#[cfg(target_os = "windows")]
impl Clone for Interop {
    fn clone(&self) -> Self {
        unsafe { (self.vtable().add_ref)(self.as_raw()) };
        Self(self.0)
    }
}

#[cfg(target_os = "windows")]
impl Drop for Interop {
    fn drop(&mut self) {
        unsafe { (self.vtable().release)(self.as_raw()) };
    }
}

/* ------------------------------------------------------------------ */
/* 会话                                                                */
/* ------------------------------------------------------------------ */

/// 持住 handler 不放：WinRT 的事件回调是引用计数的，句柄一丢回调就静默失效
#[cfg(target_os = "windows")]
struct Ctl {
    smtc: SystemMediaTransportControls,
    _handler:
        TypedEventHandler<SystemMediaTransportControls, SystemMediaTransportControlsButtonPressedEventArgs>,
}

/*
 * `TypedEventHandler` 里是裸 COM 指针，编译器不肯认它是 Send。
 * 这里的用法是安全的：整个 Ctl 只在主线程上被调用（update 走 run_on_main_thread，
 * init 在 setup 里就是主线程），`_handler` 甚至只负责保活、从不主动调用。
 */
#[cfg(target_os = "windows")]
unsafe impl Send for Ctl {}

#[cfg(target_os = "windows")]
static CTL: OnceLock<Mutex<Option<Ctl>>> = OnceLock::new();

#[cfg(target_os = "windows")]
fn cell() -> &'static Mutex<Option<Ctl>> {
    CTL.get_or_init(|| Mutex::new(None))
}

/// 主窗口收起（最小化 / 托盘隐藏）时，WebView 会被降频甚至冻住定时器——
/// 和 iOS 进后台是同一个形状，只是程度轻些。
///
/// 判据用「窗口现在是什么样」而不是记一个状态量：少一份要维护的真相，
/// 也不会因为某条 hide 路径忘了写而漏判。
#[cfg(desktop)]
fn ui_asleep(app: &AppHandle) -> bool {
    use tauri::Manager;
    match app.get_webview_window("main") {
        Some(w) => !w.is_visible().unwrap_or(true) || w.is_minimized().unwrap_or(false),
        None => false,
    }
}

#[cfg(not(desktop))]
fn ui_asleep(_app: &AppHandle) -> bool {
    false
}

/// 媒体键的「下一曲 / 上一曲」：**前端靠不住时由原生自己接**。
///
/// 返回 true = 已经交给原生处理，调用方不要再发给前端。
///
/// 2026-12-05 的日志是这条判断的由来：锁屏按下一曲 → 前端开始取链 →
/// 900ms 的「按住上一首」定时器把歌掐了（iOS 后台走静音保活，等于静音）→
/// 取链失败 → 前端排了「3 秒后自动切下一首」的定时器，而 WKWebView 在后台
/// **把 setTimeout 冻住**，那个定时器再也没跑过。用户看到的是「点了下一曲，
/// 没有下一曲，歌还停了」，卡片钉在 68.8 秒直到打开 App 才动。
///
/// 注意这不是「命令没送到」——IPC 回调照跑（`loadfail` 那条是打出来了的），
/// 冻住的只有定时器，所以这是「接力棒掉了」。原生这边的 relay 通道本来就是
/// 为「后台没人接手」写的：直链表有货直接播、没货内嵌 QuickJS 现场取链、
/// 失败同方向跳过最多三首、全废还有六轮 15 秒的自愈重试。曲终接歌走同一条，
/// 用户已经连着听过 16 首了。
///
/// 原生也接不上（原料链里连下一项都没有）才退回交给前端，死马当活马医。
fn next_prev_native(app: &AppHandle, id: &str) -> bool {
    if !matches!(id, "next" | "prev") {
        return false;
    }
    use tauri::Manager;
    let Some(p) = app.try_state::<crate::player::Player>() else {
        return false;
    };
    let bg = p.in_background();
    let asleep = ui_asleep(app);
    if !bg && !asleep {
        return false;
    }
    let ok = if id == "next" {
        p.native_next()
    } else {
        p.native_prev()
    };
    crate::append_log(
        app,
        &format!("media: {id} -> native (bg={bg} asleep={asleep}) ok={ok}"),
    );
    ok
}

/// 把系统媒体键翻成前端的动作 id。
///
/// Play / Pause 都落到 `playpause`：系统会根据我们上报的播放状态只显示其中一个，
/// 用户按下去永远是「切换」，不会出现「按了播放却又暂停」。
#[cfg(target_os = "windows")]
fn action_of(btn: SystemMediaTransportControlsButton) -> Option<&'static str> {
    if btn == SystemMediaTransportControlsButton::Play || btn == SystemMediaTransportControlsButton::Pause {
        Some("playpause")
    } else if btn == SystemMediaTransportControlsButton::Next {
        Some("next")
    } else if btn == SystemMediaTransportControlsButton::Previous {
        Some("prev")
    } else if btn == SystemMediaTransportControlsButton::Stop {
        Some("playpause")
    } else {
        None
    }
}

/// 绑定到主窗口。**必须在主线程调用**（tauri 的 setup 里正好是）。
///
/// `hwnd` 传裸值而不是 `HWND`：这样非 Windows 平台也能有完全相同的签名。
#[cfg(target_os = "windows")]
pub fn init(app: &AppHandle, hwnd: isize) -> Result<(), String> {
    init_win(app, HWND(hwnd as *mut c_void))
}

/// Apple（macOS / iOS）：hwnd 用不上（Now Playing 是进程级的，不绑窗口）
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn init(app: &AppHandle, _hwnd: isize) -> Result<(), String> {
    apple::init(app)
}

#[cfg(not(any(
    target_os = "windows",
    target_os = "macos",
    target_os = "ios"
)))]
pub fn init(_app: &AppHandle, _hwnd: isize) -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "windows")]
fn init_win(app: &AppHandle, hwnd: HWND) -> Result<(), String> {
    if cell().lock().map(|g| g.is_some()).unwrap_or(false) {
        return Ok(());
    }
    let interop: Interop = factory::<SystemMediaTransportControls, Interop>()
        .map_err(|e| format!("系统媒体控制不可用（{e}）"))?;

    let mut out: *mut c_void = std::ptr::null_mut();
    let hr = unsafe {
        (interop.vtable().get_for_window)(
            interop.as_raw(),
            hwnd,
            &<SystemMediaTransportControls as Interface>::IID,
            &mut out,
        )
    };
    if hr < 0 || out.is_null() {
        return Err(format!("媒体会话绑定失败（HRESULT 0x{:08X}）", hr));
    }
    let smtc = unsafe { <SystemMediaTransportControls as Interface>::from_raw(out) };

    // 先把能用到的按钮全打开，再启用会话：顺序反了，系统浮层会短暂只有「停止」
    let _ = smtc.SetIsPlayEnabled(true);
    let _ = smtc.SetIsPauseEnabled(true);
    let _ = smtc.SetIsNextEnabled(true);
    let _ = smtc.SetIsPreviousEnabled(true);
    let _ = smtc.SetIsStopEnabled(true);
    let _ = smtc.SetPlaybackStatus(MediaPlaybackStatus::Paused);
    let _ = smtc.SetIsEnabled(true);

    let app2 = app.clone();
    let handler = TypedEventHandler::<
        SystemMediaTransportControls,
        SystemMediaTransportControlsButtonPressedEventArgs,
    >::new(move |_sender, args| {
        if let Some(args) = args.as_ref() {
            if let Ok(btn) = args.Button() {
                if let Some(id) = action_of(btn) {
                    /* 窗口收起 / 最小化时前端接不住（见 `next_prev_native`） */
                    if next_prev_native(&app2, id) {
                        return Ok(());
                    }
                    // `source: smtc` 让前端能把「系统媒体键」和「自定义组合键」分开处理
                    // （比如用户在设置里关掉了媒体键，只该忽略前者）
                    let _ = app2.emit(
                        "hotkey://action",
                        serde_json::json!({ "id": id, "source": "smtc" }),
                    );
                }
            }
        }
        Ok(())
    });
    smtc.ButtonPressed(&handler)
        .map_err(|e| format!("媒体键回调注册失败（{e}）"))?;

    if let Ok(mut g) = cell().lock() {
        *g = Some(Ctl { smtc, _handler: handler });
    }
    Ok(())
}

/// 换歌 / 播放状态变化时调用。没有会话（初始化失败）就安静地什么都不做。
#[cfg(target_os = "windows")]
fn apply(title: &str, artist: &str, album: &str, playing: bool) {
    let g = match cell().lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    let Some(ctl) = g.as_ref() else { return };
    let _ = ctl.smtc.SetPlaybackStatus(if playing {
        MediaPlaybackStatus::Playing
    } else {
        MediaPlaybackStatus::Paused
    });
    if let Ok(up) = ctl.smtc.DisplayUpdater() {
        let _ = up.SetType(MediaPlaybackType::Music);
        if let Ok(mp) = up.MusicProperties() {
            let _ = mp.SetTitle(&HSTRING::from(title));
            let _ = mp.SetArtist(&HSTRING::from(artist));
            let _ = mp.SetAlbumTitle(&HSTRING::from(album));
        }
        let _ = up.Update();
    }
}

#[cfg(target_os = "windows")]
pub fn update(
    app: &AppHandle,
    title: String,
    artist: String,
    album: String,
    playing: bool,
    _cover: String,
    _position: f64,
    _duration: f64,
    _fav: bool,
) {
    let _ = app.run_on_main_thread(move || apply(&title, &artist, &album, playing));
}

/* ------------------------------------------------------------------ */
/* 非 Windows：保留同名接口，不报错                                      */
/* ------------------------------------------------------------------ */

#[cfg(not(any(
    target_os = "windows",
    target_os = "macos",
    target_os = "ios"
)))]
pub fn update(
    _app: &AppHandle,
    _t: String,
    _a: String,
    _al: String,
    _p: bool,
    _cover: String,
    _position: f64,
    _duration: f64,
    _fav: bool,
) {
}

/// 只翻「播放 / 暂停」并把元信息按上一次推的再发一遍（Apple 平台）。
///
/// 给画中画窗口的播放键用：那条路径由 Swift 直接落到 Rust 的
/// `ios_media::handle_remote_command`，不经过本模块的 `dispatch`，
/// 所以锁屏那张「正在播放」卡不会自己跟着翻。没有这一句，用户按画中画的暂停，
/// 声音停了，锁屏卡还画着 ▶。
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn refresh_state(playing: bool, pos: f64, dur: f64) {
    apple::reapply(playing, pos, dur);
}

/// 非 Apple：没有系统「正在播放」卡，保持同名接口。
#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub fn refresh_state(_playing: bool, _pos: f64, _dur: f64) {}

/// 只补进度的心跳（1 秒一次，不写日志）。见 `apple::PUSH_AT` 的注释。
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn refresh_position(pos: f64, dur: f64) {
    apple::reapply_quiet(true, pos, dur);
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub fn refresh_position(_pos: f64, _dur: f64) {}

/// 暂停期间的低频心跳：状态照实是「暂停」，也不写日志。
///
/// 暂停时我们已经停了音频输出（静音渲染会让系统把卡片画成「正在播放」），
/// 只保持 `AVAudioSession` active。这条按几秒的节奏补一次卡，治两件事：
/// · 「输出刚停」那一刻系统可能把卡片推断成在播；
/// · `MPNowPlayingInfoCenter` 里那份字典长时间没人认领时，系统会在进程
///   挂起 / 唤醒的边界上把它收走——卡没了，用户想接着听只能重新打开 App。
/// App 真被挂起后这条线程会停，卡片由系统按「暂停的 Now Playing」保留。
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn refresh_idle(pos: f64, dur: f64) {
    apple::reapply_quiet(false, pos, dur);
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub fn refresh_idle(_pos: f64, _dur: f64) {}

/// 系统卡上一次写进去的播放态（-1 = 没写/已撤）。
/// 250ms 对表线程用它跟引擎比，见 `apple::PUSHED` 的注释。非 iOS 恒 -1。
#[cfg(target_os = "ios")]
pub fn pushed_playing() -> i8 {
    apple::pushed_playing()
}

#[cfg(not(target_os = "ios"))]
pub fn pushed_playing() -> i8 {
    -1
}

/// 距上一次把系统「正在播放」卡摆好过了多少秒（0 = 卡还没写过 / 已撤）。
///
/// 250ms 对表线程拿它做「1 秒一喂」的节流，见 `apple::PUSH_AT` 的注释。
/// 非 Apple 平台没有这张卡，恒 0。
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn card_age() -> f64 {
    apple::card_age()
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub fn card_age() -> f64 {
    0.0
}

/// 心跳静默期：用户正在锁屏上拖进度条时为 true，这时候不许喂位置。
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn card_held() -> bool {
    apple::card_held()
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub fn card_held() -> bool {
    false
}

/// 换歌挂起：从「卡推到 0」到「引擎真的换过去」之间，心跳不许拿旧歌的位置覆盖它。
/// 参数是换歌**之前**引擎播的那一首（见 `apple::mark_pending`）。
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn mark_pending(cur: usize) {
    apple::mark_pending(cur);
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub fn mark_pending(_cur: usize) {}

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn card_pending_for(cur: usize) -> bool {
    apple::card_pending_for(cur)
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub fn card_pending_for(_cur: usize) -> bool {
    false
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn clear_pending() {
    apple::clear_pending();
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub fn clear_pending() {}

/// 歌词换句了没有：心跳据此立刻重推，不等 1 秒的进度节拍。
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn lyric_turn(pos: f64) -> bool {
    apple::lyric_turn(pos)
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub fn lyric_turn(_pos: f64) -> bool {
    false
}

/// 灵动岛开关打开后的即时对账：立刻撤系统「正在播放」卡（岛上小黑点的根源）。
/// 关闭方向不用这里管——`apply` 在下一次切歌/暂停恢复时看到开关已关就自动
/// 重发系统卡（state ticker 也在兜底）。
#[cfg(target_os = "ios")]
pub fn suppress_now_playing() {
    apple::suppress_now_playing();
}

#[cfg(not(target_os = "ios"))]
pub fn suppress_now_playing() {}

/// 把音频会话重新要回来（iOS）。resume 之前调一次。
///
/// 为什么需要：暂停得久了（尤其熄屏、切到别的 App），iOS 会把我们的
/// `AVAudioSession` 收回。这时 `sink.play()` 本身不报错，但音频单元要重新起来
/// ——用户听到的就是「点播放先卡一下才出声」。重新 `setActive` 一次把这步提前，
/// 已经在播时这一下是幂等的。
#[cfg(target_os = "ios")]
pub fn ensure_session() {
    apple::reactivate();
}

#[cfg(not(target_os = "ios"))]
pub fn ensure_session() {}

/* -------------------  App 前后台标志（iOS）  ------------------- */

/// iOS App 是否在后台。由 `observe_app_lifecycle` 的通知维护（与
/// `Player::set_background` 同源，这里留一份给 smtc 自己的守卫读，
/// 免得穿过 player 的状态拿不到）。
#[cfg(target_os = "ios")]
static APP_BG: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 进/出后台时更新标志（iOS；其它平台空实现）。
#[cfg(target_os = "ios")]
pub fn note_app_bg(bg: bool) {
    APP_BG.store(bg, std::sync::atomic::Ordering::SeqCst);
}

#[cfg(not(target_os = "ios"))]
pub fn note_app_bg(_bg: bool) {}

/// 「别人安静时才要回会话」的 ensure_session（iOS）。
///
/// 后台的卡片保活家务（后台暂停收尾、暂停心跳、收画中画窗后重推卡）都会
/// 把刚被系统收回的会话补激活。但**别人正在出声时**——抖音刚把我们打断、
/// 正要起播——`setActive` 会把对方的声掐掉：用户看到「抖音被掐一次」，
/// 对方重新激活我们又收一条 began（日志里每轮两条 began 就是这么来的）。
/// 看门狗那条路早有同样的守卫（见 `other_audio_playing` 的注释），家务路
/// 这里补齐：在后台 + 别人在出声 → 这次不激活。暂停的 Now Playing 本来
/// 就会被系统留在锁屏（见 player.rs `Cmd::Pause` 的注释）；用户回前台点
/// 播放走的是不带守卫的 [`ensure_session`]——那是用户意图，该抢就抢。
#[cfg(target_os = "ios")]
pub fn ensure_session_if_quiet() {
    if APP_BG.load(std::sync::atomic::Ordering::SeqCst) && apple::other_audio_playing() {
        crate::player::log("audio: ensure_session 跳过（后台且别人在出声，不抢会话）");
        return;
    }
    ensure_session();
}

#[cfg(not(target_os = "ios"))]
pub fn ensure_session_if_quiet() {}

/// 不管三七二十一，重新激活一次音频会话（iOS）。
///
/// `ensure_session` 是幂等的：category 已是 playback 且 `isActive` 为真就直接
/// 返回。但**拔耳机之后那个 `isActive` 可能还是 true，声音却已经进了死路**
/// （2026-12-05：用户摘耳机→歌停→再戴上按播放，锁屏卡显示在播、一点声没有）。
/// 这时候要的是「再要一次会话」，不是「看一眼觉得没事就走」。
#[cfg(target_os = "ios")]
pub fn ensure_session_hard() {
    let _ = apple::reactivate_hard();
}

#[cfg(not(target_os = "ios"))]
pub fn ensure_session_hard() {}

/// 中断结束了没有？结束就顺手把会话要回来（iOS）。
///
/// 2026-12-08：蓝牙断开只发 Began 不发 Ended，日志里 4 次 began / 0 次 ended，
/// 位置冻在 209 秒 9 分钟不动。心跳拿它当看门狗，几秒试一次，拿到了就恢复。
#[cfg(target_os = "ios")]
pub fn try_end_interruption() -> bool {
    apple::try_end_interruption()
}

#[cfg(not(target_os = "ios"))]
pub fn try_end_interruption() -> bool {
    false
}

/// 此刻是否有别的 App 在出声（iOS）。`relay` 等源期间中断结束时用：
/// 别的 App 还在放就继续让路，别把静默保活拉起来掐对方。
#[cfg(target_os = "ios")]
pub fn other_audio_playing() -> bool {
    apple::other_audio_playing()
}

#[cfg(not(target_os = "ios"))]
pub fn other_audio_playing() -> bool {
    false
}

/// 读一次当前输出口，跟上次记账比；变了就返回 true（iOS）。
///
/// 通知那一路**在本机实测里一次都没到过**：2026-12-05 用户摘耳机，整份日志
/// 里 `[route]` 零行，只有系统发来的 `smtc.rcc pause`。所以不能只靠通知，
/// 得有一个自己的心跳去读 `AVAudioSession.currentRoute.outputs[0]`。
/// 250ms 一拍、五个 msg_send，代价可以忽略。
#[cfg(target_os = "ios")]
pub fn route_flap() -> bool {
    apple::route_flap()
}

#[cfg(not(target_os = "ios"))]
pub fn route_flap() -> bool {
    false
}

/// 锁屏/控制中心那颗 ♥ 的「实心 / 空心」。
///
/// 系统不认我们在卡片里写的任何字段——那颗键是 `MPRemoteCommandCenter.likeCommand`
/// 自己画出来的，**只有 `isActive` 能染**。不设它，收藏成功之后它一直画空心的，
/// 用户看到的就是「点了收藏，心没变」（2026-11-24 反馈）。
#[cfg(target_os = "ios")]
pub fn set_like(on: bool) {
    apple::set_like(on);
}

#[cfg(not(target_os = "ios"))]
pub fn set_like(_on: bool) {}

/// 这首歌收没收藏（小抄本，见 `apple::FAV_MEMO`）。
///
/// 原生自己接歌（曲终自动接 / 锁屏点下一首）推系统卡时用：收藏列表只有前端
/// 有一份，原生自己推卡就得先问这份小抄本，否则那颗 ♡ 会被抹成空心
/// （用户 2026-12-05 实报：「收藏状态和应用里的不一致」）。
///
/// `None` = 从没见过这首歌（调用方用它自己带的默认值）。
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn fav_memo(title: &str, artist: &str) -> Option<bool> {
    apple::fav_memo(title, artist)
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub fn fav_memo(_title: &str, _artist: &str) -> Option<bool> {
    None
}

/// 用户主动暂停：取消「等耳机回来接着放」的意图（iOS 路由变化那条用）。
#[cfg(target_os = "ios")]
pub fn clear_route_intent() {
    apple::clear_route_intent();
}

#[cfg(not(target_os = "ios"))]
pub fn clear_route_intent() {}

/// 当前推给系统「正在播放」卡的歌名 / 歌手（灵动岛心跳读这份，不再各存一份）。
#[cfg(target_os = "ios")]
pub fn last_meta() -> (String, String) {
    apple::last_meta()
}

/// 系统卡当前用的封面（灵动岛心跳换封面字节用）。
#[cfg(target_os = "ios")]
pub fn last_cover() -> String {
    apple::last_cover()
}

/* ------------------------------------------------------------------ */
/* Apple（macOS / iOS）：MPNowPlayingInfoCenter + MPRemoteCommandCenter  */
/*                                                                      */
/* 对应 Windows 的 SMTC：锁屏 / 控制中心 / 耳机按键都走这一套。          */
/* 两端 API 完全一样，所以共用一个模块；iOS 只多两件 macOS 没有的事：    */
/*   ① AVAudioSession 必须显式配成 playback + 激活，否则熄屏/切后台      */
/*      系统直接掐掉音频（cpal 的 iOS host 从不配，见其 mod.rs 的 TODO）*/
/*   ② UIApplication 要走 beginReceivingRemoteControlEvents            */
/* 按键回发同样是 `hotkey://action`（source=smtc），前端零改动。         */
/* 故意用裸 msg_send 而不是 objc2-media-player 的强类型包装：            */
/* 那套 API 的 NSDictionary 泛型值类型在 0.2/0.3 之间改过一轮，          */
/* 裸调用只依赖 selector 名，跨版本稳定得多。                            */
/* ------------------------------------------------------------------ */

#[cfg(any(target_os = "macos", target_os = "ios"))]
use objc2::rc::Retained;
#[cfg(any(target_os = "macos", target_os = "ios"))]
use objc2::runtime::AnyObject;

#[cfg(any(target_os = "macos", target_os = "ios"))]
mod apple {
    use super::*;
    use objc2::class;
    use std::ffi::CString;
    use std::sync::OnceLock;

    static INSTALLED: OnceLock<()> = OnceLock::new();

    /// NSString：直接 stringWithUTF8String，免开 objc2-foundation 的强类型
    unsafe fn ns(s: &str) -> Retained<AnyObject> {
        let c = CString::new(s).unwrap_or_default();
        let p: Retained<AnyObject> =
            objc2::msg_send![class!(NSString), stringWithUTF8String: c.as_ptr()];
        p
    }

    /// NSNumber（double）：进度、时长、播放速率都走它
    unsafe fn num(v: f64) -> Retained<AnyObject> {
        objc2::msg_send![class!(NSNumber), numberWithDouble: v]
    }

    extern "C" {
        fn objc_autoreleasePoolPush() -> *mut std::ffi::c_void;
        fn objc_autoreleasePoolPop(ctx: *mut std::ffi::c_void);
        fn dlopen(path: *const std::ffi::c_char, mode: i32) -> *mut std::ffi::c_void;
    }

    /* ---------------- iOS：把音频会话与远控事件接起来 ---------------- */

    /// 把 MediaPlayer / AVFoundation 拉进进程。
    ///
    /// 为什么要 dlopen 而不是指望链接：`class!` 宏在类查不到时是**直接 panic**
    /// （objc2 的 CachedClass::get 里写着 `panic!("class {name} could not be found")`）。
    /// iOS 上 Rust 编成静态库再交给 Xcode 链接，rustc 记下的 framework 依赖不一定
    /// 传到最终那条链接命令；一旦没链上就是启动即崩，还不是「功能不可用」。
    /// dlopen 一个已经加载的库是幂等的，多调没代价。
    fn load_frameworks() {
        const RTLD_LAZY: i32 = 0x1;
        for p in [
            "/System/Library/Frameworks/MediaPlayer.framework/MediaPlayer",
            // iOS 12 起 AVAudioSession 拆进了 AVFAudio，但 AVFoundation 仍会
            // 把它带进来。两个都试，谁先到算谁。
            #[cfg(target_os = "ios")]
            "/System/Library/Frameworks/AVFAudio.framework/AVFAudio",
            #[cfg(target_os = "ios")]
            "/System/Library/Frameworks/AVFoundation.framework/AVFoundation",
        ] {
            if let Ok(c) = CString::new(p) {
                unsafe { dlopen(c.as_ptr(), RTLD_LAZY) };
            }
        }
    }

    /// 按名字取类，取不到就返回 None（不 panic）。
    /// `class!` 对缺失类会 panic，所有「可能不在」的类都走这里。
    fn cls(name: &str) -> Option<&'static objc2::runtime::AnyClass> {
        let c = CString::new(name).ok()?;
        objc2::runtime::AnyClass::get(&c)
    }

    /// NSError 的本地化描述，拼在错误信息后面用于排查
    #[cfg(target_os = "ios")]
    unsafe fn ns_err(e: *mut AnyObject) -> String {
        if e.is_null() {
            return String::new();
        }
        let d: *mut AnyObject = objc2::msg_send![e, localizedDescription];
        if d.is_null() {
            return String::new();
        }
        let p: *const std::ffi::c_char = objc2::msg_send![d, UTF8String];
        if p.is_null() {
            return String::new();
        }
        format!("：{}", std::ffi::CStr::from_ptr(p).to_string_lossy())
    }

    /// 当前 App 的前后台状态：0=active 1=inactive 2=background，查不到 -1。
    ///
    /// 只用来给 `smtc.rcc` 那行日志加一列。系统媒体命令只可能来自系统 UI
    /// （锁屏 / 控制中心 / 灵动岛 / 耳机）——有了这一列，下次再出现「自己暂停」
    /// 就能分清是手机锁着时按的，还是 App 开着被误触的。
    #[cfg(target_os = "ios")]
    unsafe fn app_state() -> i64 {
        let p: *mut AnyObject = objc2::msg_send![class!(UIApplication), sharedApplication];
        if p.is_null() {
            return -1;
        }
        objc2::msg_send![p, applicationState]
    }

    #[cfg(not(target_os = "ios"))]
    unsafe fn app_state() -> i64 {
        -1
    }

    /// 把音频会话配成「播放」并激活。
    ///
    /// 这一步同时决定三件事，缺一件体验就是坏的：
    ///   · category = playback → **静音拨片不再掐掉声音**（默认的 SoloAmbient 会被静音键吃掉）
    ///   · category = playback → **允许熄屏/切后台继续出声**。Info.plist 里的
    ///     `UIBackgroundModes=audio` 只是「声明资格」，不配 category 等于没申请。
    ///   · setActive → 真正把会话从系统手里要过来
    ///
    /// cpal 的 iOS host 从头到尾没碰过这套 API（其 mod.rs 里只有 TODO 注释），
    /// 所以必须在 App 启动时自己来。
    #[cfg(target_os = "ios")]
    fn setup_audio_session() -> Result<(), String> {
        let Some(session_cls) = cls("AVAudioSession") else {
            return Err("AVAudioSession 类不存在（AVFAudio 未加载）".into());
        };
        unsafe {
            let sess: *mut AnyObject = objc2::msg_send![session_cls, sharedInstance];
            if sess.is_null() {
                return Err("AVAudioSession 拿不到（MediaPlayer/AVFAudio 未加载）".into());
            }
            let cat = ns("AVAudioSessionCategoryPlayback");
            /*
             * 幂等：已经配成 playback 且已激活就**什么都别做**。
             *
             * `resume()` 每次点播放都会调到这里（为了把被系统收回的会话要回来）。
             * 但 `setCategory` 不是无害的——重复设同一个 category 也会发
             * `AVAudioSessionRouteChangeNotification`（reason = CategoryChange），
             * 而这一版的路由监听会据此动作；即使不算路由监听，系统重配音频单元
             * 也会让刚 `s.play()` 的声音顿一下。用户听到的就是
             * 「点播放先响一下 → 又停 → 转圈 → 再从头播」（2026-11-25 反馈）。
             *
             * 已经对了就跳过：会话确实被收回（active=false）时仍会 setActive，
             * category 被别处改掉时仍会重设——该救的两条路都留着，只去掉无谓的
             * 重复 setCategory。
             */
            let cur: *mut AnyObject = objc2::msg_send![sess, category];
            let active: bool = objc2::msg_send![sess, isActive];
            /* msg_send 的返回类型单独标出来，别让 if 表达式替它推断（iOS 分支本地编不到） */
            let same: bool = if cur.is_null() {
                false
            } else {
                let s: bool = objc2::msg_send![cur, isEqualToString: &*cat];
                s
            };
            let already_playback = same;
            if already_playback && active {
                return Ok(());
            }
            if !already_playback {
                let mode = ns("AVAudioSessionModeDefault");
                let mut err: *mut AnyObject = std::ptr::null_mut();
                let ok: bool = objc2::msg_send![
                    sess,
                    setCategory: &*cat,
                    mode: &*mode,
                    options: 0usize,
                    error: &mut err
                ];
                if !ok {
                    return Err(format!("setCategory(playback) 失败{}", ns_err(err)));
                }
            }
            if !active {
                let mut err2: *mut AnyObject = std::ptr::null_mut();
                let ok2: bool = objc2::msg_send![sess, setActive: true, error: &mut err2];
                if !ok2 {
                    return Err(format!("setActive 失败{}", ns_err(err2)));
                }
            }
            /*
             * 会话一激活就把「当前输出口」记成基准。
             *
             * `observe_route_changes` 里那次 `snapshot_out()` 跑在 init 更早的位置，
             * 那时会话还没 active，`currentRoute` 经常返回空 —— 基准于是留空，
             * 用户一点播放、系统补发 reason=2 时没有对照物，被当成「拔了耳机」
             * （2026-12-03 21:00：起播 0.2 秒就暂停）。这一步补上基准，
             * 下一次真拔耳机 / 蓝牙断开才判得准。
             */
            snapshot_out();
        }
        Ok(())
    }

    /// 重新激活音频会话（`ensure_session` 的实体，见外面的说明）。
    #[cfg(target_os = "ios")]
    pub(super) fn reactivate() {
        let _ = setup_audio_session();
    }

    /// 强行再激活一次（不看 `isActive` 那份缓存判断，见 `ensure_session_hard`）。
    ///
    /// 返回「系统这次给没给」——看门狗靠它判断中断到底结束了没有：别的 App 还
    /// 占着会话时 `setActive` 会失败，成功就说明硬件已经还回来了。
    pub(super) fn reactivate_hard() -> bool {
        unsafe {
            let Some(session_cls) = cls("AVAudioSession") else {
                return false;
            };            let sess: *mut AnyObject = objc2::msg_send![session_cls, sharedInstance];
            if sess.is_null() {
                return false;
            }
            let mut err: *mut AnyObject = std::ptr::null_mut();
            let ok: bool = objc2::msg_send![sess, setActive: true error: &mut err];
            crate::player::log(&format!("audio: session reactivate (hard) ok={ok}"));
            ok
        }
    }

    /// 别家 App 这会儿还在出声吗？
    ///
    /// 中断之后我们**不能**仗着自己是 `playback` 会话就去抢：用户正在听微信语音 /
    /// 看视频，我们一 `setActive` 就把对方的声掐了。先问一句，等它自己结束。
    ///
    /// 用 `isOtherAudioPlaying`：iOS 6 就有，iOS 17 起标了 deprecated 但仍在。
    /// 裸 `msg_send` 打一个点不存在的方法会直接 unrecognized selector 崩，
    /// 所以先 `respondsToSelector` 探一下。
    #[cfg(target_os = "ios")]
    pub(super) fn other_audio_playing() -> bool {
        unsafe {
            let Some(session_cls) = cls("AVAudioSession") else {
                return false;
            };
            let sess: *mut AnyObject = objc2::msg_send![session_cls, sharedInstance];
            if sess.is_null() {
                return false;
            }
            let sel = objc2::sel!(isOtherAudioPlaying);
            let has: bool = objc2::msg_send![sess, respondsToSelector: sel];
            if !has {
                return false;
            }
            let v: bool = objc2::msg_send![sess, isOtherAudioPlaying];
            v
        }
    }

    /// 中断看门狗的一次尝试：别的 App **连着两拍**都静着、会话也拿回来了 → `true`。
    ///
    /// 为什么要两拍（2026-12-13）：抖音这类 App 冷启动的头两三秒**还没出声**，
    /// 单次 `isOtherAudioPlaying` 读到的就是 false。照一次判据去抢会话，它一出声
    /// 又把我们踢掉，来回两三轮，最后连自己那条流都废了（用户听到「反复被打断，
    /// 然后自己停了」）。隔几十毫秒连读两次没意义——两次之间至少隔 1 秒，对方
    /// 真在放就一定读得到。
    ///
    /// 样本时间戳存在 `OTHER_SILENT` 里：上一次「安静」是什么时候。本次安静且
    /// 距上次 ≥1.2 秒 → 判静；否则记下时刻，这一拍先不恢复。
    #[cfg(target_os = "ios")]
    pub(super) fn try_end_interruption() -> bool {
        use std::time::Instant;

        if other_audio_playing() {
            if let Ok(mut g) = OTHER_SILENT.lock() {
                *g = None;
            }
            return false;
        }
        let now = Instant::now();
        let long_enough = {
            let mut g = match OTHER_SILENT.lock() {
                Ok(g) => g,
                Err(e) => e.into_inner(),
            };
            match *g {
                Some(t) if now.duration_since(t).as_millis() >= 1_200 => {
                    *g = None;
                    true
                }
                Some(_) => false,
                None => {
                    *g = Some(now);
                    false
                }
            }
        };
        if !long_enough {
            return false;
        }
        reactivate_hard()
    }

    /// 轮询版的路由变化检测：读当前输出口，和 `LAST_OUT` 比。
    #[cfg(target_os = "ios")]
    pub(super) fn route_flap() -> bool {
        let Some(now) = (unsafe { current_out() }) else {
            return false;
        };
        /* 先 clone 出来再比：`*g = Some(now)` 会就地 drop 那个 String，
           拿着它的 `&str` 去比较的同时赋值是借用冲突。 */
        let prev = LAST_OUT.lock().ok().and_then(|g| g.clone());
        match prev {
            Some(p) if p == now => false,
            Some(p) => {
                crate::player::log(&format!("[route] poll {p} -> {now}"));
                if let Ok(mut g) = LAST_OUT.lock() {
                    *g = Some(now);
                }
                true
            }
            /* 还没有基准（init 那条 snapshot 没读到）：只记下，不算变化 */
            None => {
                if let Ok(mut g) = LAST_OUT.lock() {
                    *g = Some(now);
                }
                false
            }
        }
    }

    /// 让 App 接收远控事件（锁屏/控制中心/耳机线的按钮都经由此路）
    #[cfg(target_os = "ios")]
    unsafe fn begin_remote_events() {        let app: *mut AnyObject = objc2::msg_send![class!(UIApplication), sharedApplication];
        if app.is_null() {
            return;
        }
        let _: () = objc2::msg_send![app, beginReceivingRemoteControlEvents];
    }

    /// 来电 / 别的 App 抢音频时的中断处理。
    ///
    /// 不处理的后果很具体：电话挂断后播放器仍然是 `playing`，但声音永远不回来
    /// ——cpal 还在往音频单元写，只是会话被系统挂起，谁也不会主动把它恢复。
    #[cfg(target_os = "ios")]
    fn observe_interruptions(app: &AppHandle) {
        const BEGAN: usize = 1;
        const ENDED: usize = 0;
        const SHOULD_RESUME: usize = 1;
        use std::ptr::NonNull;
        use tauri::Manager;
        unsafe {
            let center: *mut AnyObject =
                objc2::msg_send![class!(NSNotificationCenter), defaultCenter];
            if center.is_null() {
                return;
            }
            let name = ns("AVAudioSessionInterruptionNotification");
            let app2 = app.clone();
            let block = block2::StackBlock::new(move |note: NonNull<AnyObject>| {
                unsafe {
                    let user: *mut AnyObject = objc2::msg_send![note.as_ptr(), userInfo];
                    if user.is_null() {
                        return;
                    }
                    let k = ns("AVAudioSessionInterruptionTypeKey");
                    let v: *mut AnyObject = objc2::msg_send![user, objectForKey: &*k];
                    if v.is_null() {
                        return;
                    }
                    let t: usize = objc2::msg_send![v, unsignedIntegerValue];
                    match t {
                        // Began：别跟系统抢，先自己停，并记下「输出流已被系统打断」
                        BEGAN => {
                            if let Ok(mut last) = OTHER_SILENT.lock() {
                                *last = None;
                            }
                            /*
                             * **正在重建输出流：这条中断是我们自己引起的。**
                             *
                             * 重建要重新配置音频会话（`setActive` / 新建 AudioUnit），
                             * iOS 会回一条 `AVAudioSessionInterruptionNotification`。
                             * 照下面那条路 `pause_now()`，刚起来的播放当场被停掉；
                             * 前端 900ms 回查判「resume 死了」→ 重新加载 → 又重建
                             * → 又一条中断……用户看到的就是「点播放又自动暂停，
                             * 反复好几次」（2026-12-06「山风山风等等我」实报）。
                             *
                             * 这里只忽略「重建进行中 / 刚结束」的那一小段，
                             * 真来电 / 别的 App 抢会话会落在窗口之外，照常处理。
                             */
                            if let Some(p) = app2.try_state::<crate::player::Player>() {
                                if p.rebuilding_now() {
                                    crate::append_log(
                                        &app2,
                                        "interruption: began during rebuild -> ignored",
                                    );
                                    return;
                                }
                            }
                            /*
                             * 收画中画窗也会让音频会话「中断」一下（AVKit 终止
                             * PiP 播放）。那不是来电/别人抢音频，暂停了音乐就是
                             * 用户说的「关桌面歌词，歌停了」（2026-11-29）。
                             *
                             * 但「被打断」这件事照记：万一真是收窗时把流弄死了，
                             * 后面 resume 会走重建 stream 那条（见 player.rs）。
                             * 意图也记成「在播」——这条路上我们没停，中断结束时
                             * 只要真发现声音没了，就还有一次自己接回来的机会。
                             */
                            if crate::ios_media::pip_closing() {
                                if let Some(p) = app2.try_state::<crate::player::Player>() {
                                    let (_, playing, _, _) = p.state_lite();
                                    p.note_interruption(playing);
                                    p.mark_audio_interrupted();
                                }
                                crate::append_log(&app2, "interruption: kept playing (closing pip)");
                                return;
                            }
                            let Some(p) = app2.try_state::<crate::player::Player>() else {
                                return;
                            };
                            let (_, playing, pos, dur) = p.state_lite();
                            // 音频线程收到 Pause 后会放下 want_play，先记录原曲和意图。
                            p.note_interruption(playing);
                            p.mark_audio_interrupted();
                            p.pause_now();
                            /*
                             * **给这次中断挂一个看门狗。**
                             *
                             * 蓝牙断开 / 耳机被别的设备抢走这类中断，iOS 只发
                             * Began 不发 Ended（2026-12-08 日志：4 次 began、
                             * 0 次 ended，位置停在 209 秒整整 9 分钟，用户
                             * 以为在播）。恢复逻辑全写在 Ended 分支里，于是
                             * 永远等不到——必须自己判「它结束了没有」。
                             *
                             * 只给「本来在播」的挂：本来就暂停着的中断，用户
                             * 没在等声音回来，看门狗一恢复就成了自己偷偷开播。
                             */
                            if playing {
                                p.mark_interrupt_begin(crate::player::now_ms());
                            } else if p.relay_waiting() {
                                /*
                                 * 曲终接歌失败、后台还在等源时被别的 App 打断：
                                 * `was_playing` 是 false，但 relay 自愈还没收手。
                                 * 同样挂看门狗，等对方安静了把静默保活续回来，
                                 * 否则进程被挂起、重试线程冻死到回前台。
                                 */
                                p.mark_interrupt_begin(crate::player::now_ms());
                            }
                            /*
                             * 不管本来在不在播，都把「暂停态补推」挂上。
                             *
                             * `pause_now()` 走的是 `hold: false`（让路），它会把
                             * `pause_hold_until` 清零——心跳于是不再补推系统卡，
                             * 卡上的字和进度就停在被打断那一刻（日志里
                             * `age=465.2` 就是这么来的）。补一次，让卡在我们
                             * 还在跑的时候一直是「暂停」这张正确的脸：rate=0，
                             * 绝不会被画成在播。
                             */
                            p.hold_paused();
                            reapply(false, pos, dur);
                            crate::append_log(
                                &app2,
                                &format!("interruption: began was_playing={playing}"),
                            );
                        }
                        ENDED => {
                            let Some(p) = app2.try_state::<crate::player::Player>() else {
                                return;
                            };
                            p.clear_interrupt_watch();
                            let ticket = p.take_interruption();
                            let key = ns("AVAudioSessionInterruptionOptionKey");
                            let value: *mut AnyObject = objc2::msg_send![user, objectForKey: &*key];
                            let should = !value.is_null() && {
                                let options: usize = objc2::msg_send![value, unsignedIntegerValue];
                                options & SHOULD_RESUME != 0
                            };
                            crate::append_log(&app2, &format!(
                                "interruption: ended should_resume={should} was_playing={}",
                                ticket.is_some()
                            ));
                            if let Some(ticket) = ticket.filter(|_| should) {
                                // 等待已投递的让路暂停落地。只恢复这次中断的播放器。
                                let h = app2.clone();
                                std::thread::spawn(move || {
                                    std::thread::sleep(std::time::Duration::from_millis(350));
                                    if let Some(p) = h.try_state::<crate::player::Player>() {
                                        p.recover_interruption(ticket);
                                    }
                                });
                            } else if should && p.relay_waiting() && !other_audio_playing() {
                                p.rearm_relay_hold();
                            } else {
                                p.hold_paused();
                            }
                        }
                        _ => {}
                    }
                }
            });
            let _: Retained<AnyObject> = objc2::msg_send![
                center,
                addObserverForName: &*name,
                object: std::ptr::null_mut::<AnyObject>(),
                queue: std::ptr::null_mut::<AnyObject>(),
                usingBlock: &block
            ];
        }
    }

    /*
     * App 进/出后台：维护「暂停态补推」的窗口，并在回到前台时按真值重推卡片。
     *
     * 2026-12-04 曾用静音渲染保活来防止暂停后卡片消失；但系统「正在播放」卡的
     * 键看的是**真实音频输出**，静音渲染会让它把暂停画成 ⏸「正在播放」
     * （2026-12-05 用户报）。现在暂停时停输出、只保持 `AVAudioSession` active，
     * 由系统按「暂停的 Now Playing」保留卡片（见 `Cmd::Pause` / `Cmd::HoldPause`）。
     *
     * · 进后台：若当前是用户暂停，记 `pause_hold_until`，让对表线程补推暂停态；
     * · 回前台 / 重新 active：立刻按引擎真值重推一次，纠正挂起期间系统的推断；
     * · 音频线程在回前台时也会停掉残留的保活/输出。
     */
    #[cfg(target_os = "ios")]
    fn observe_app_lifecycle(app: &AppHandle) {
        use std::ptr::NonNull;
        use tauri::Manager;
        unsafe {
            let center: *mut AnyObject =
                objc2::msg_send![class!(NSNotificationCenter), defaultCenter];
            if center.is_null() {
                return;
            }
            /* 进后台 */
            let h1 = app.clone();
            let bg = block2::StackBlock::new(move |_n: NonNull<AnyObject>| unsafe {
                note_app_bg(true);
                if let Some(p) = h1.try_state::<crate::player::Player>() {
                    p.set_background(true);
                    p.hold_paused();
                }
                crate::append_log(&h1, "app: entered background");
            });
            let name = ns("UIApplicationDidEnterBackgroundNotification");
            let _: Retained<AnyObject> = objc2::msg_send![
                center,
                addObserverForName: &*name,
                object: std::ptr::null_mut::<AnyObject>(),
                queue: std::ptr::null_mut::<AnyObject>(),
                usingBlock: &bg
            ];
            /* 回前台 */
            let h2 = app.clone();
            let fg = block2::StackBlock::new(move |_n: NonNull<AnyObject>| unsafe {
                note_app_bg(false);
                if let Some(p) = h2.try_state::<crate::player::Player>() {
                    p.set_background(false);
                    /*
                     * 立刻按引擎真值重推一次。
                     *
                     * 后台被系统挂起的那段时间里，卡片可能被推断成「在播」；
                     * 亮屏 / 回 App 这一下必须当场纠正，不能等 250ms 对表
                     * 线程（它可能还要等好几秒，且马上又会被冻住）。
                     */
                    let (_, playing, pos, dur) = p.state_lite();
                    crate::append_log(
                        &h2,
                        &format!("smtc.fg reapply playing={playing}"),
                    );
                    reapply(playing, pos.max(0.0), dur);
                }
                crate::append_log(&h2, "app: entered foreground");
                /*
                 * 息屏期间原生接的几首，封面下载基本全废（后台网络被 iOS 掐）：
                 * 卡片上留着「无封面」那一版。亮屏这一刻是免费的自救窗口——
                 * 补一次当前这首的封面，用户不去打开 App 也能看到图。
                 */
                refetch_current_cover(&h2);
            });
            let name2 = ns("UIApplicationWillEnterForegroundNotification");
            let _: Retained<AnyObject> = objc2::msg_send![
                center,
                addObserverForName: &*name2,
                object: std::ptr::null_mut::<AnyObject>(),
                queue: std::ptr::null_mut::<AnyObject>(),
                usingBlock: &fg
            ];
            /*
             * 「重新 active」也补一次。
             *
             * `WillEnterForeground` 只在从后台回来时发；从控制中心 / 来电 /
             * 画中画收起这些「只是 inactive」的路径回来时只有 `DidBecomeActive`。
             * 这些路径同样可能让系统重新推断播放态，顺手纠一次，成本只是一次
             * 字典重推。
             */
            let h3 = app.clone();
            let act = block2::StackBlock::new(move |_n: NonNull<AnyObject>| unsafe {
                if let Some(p) = h3.try_state::<crate::player::Player>() {
                    let (_, playing, pos, dur) = p.state_lite();
                    reapply(playing, pos.max(0.0), dur);
                }
            });
            let name3 = ns("UIApplicationDidBecomeActiveNotification");
            let _: Retained<AnyObject> = objc2::msg_send![
                center,
                addObserverForName: &*name3,
                object: std::ptr::null_mut::<AnyObject>(),
                queue: std::ptr::null_mut::<AnyObject>(),
                usingBlock: &act
            ];
        }
    }

    /*
     * 蓝牙耳机断开后重连，用户不会再去点播放——他以为「耳机回来了，歌自己接着放」。
     *
     * iOS 不会替我们做这件事：路由一断，系统把会话挂起（我们这边收到
     * `AVAudioSessionRouteChangeNotification`，reason = OldDeviceUnavailable），
     * 重连时只发一个 NewDeviceAvailable，**不恢复播放**。安卓那套
     * `ACTION_AUDIO_BECOMING_NOISY` + 焦点恢复的体感，就差了这一段。
     *
     * 判据必须是「断开那一刻真的在播」：用户自己暂停之后再去插拔耳机，
     * 不该被我们擅自开始放。
     */
    #[cfg(target_os = "ios")]
    static ROUTE_RESUME: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);

    #[cfg(target_os = "ios")]
    pub(super) fn clear_route_intent() {
        ROUTE_RESUME.store(false, std::sync::atomic::Ordering::SeqCst);
    }

    #[cfg(target_os = "ios")]
    fn was_playing(app: &AppHandle) -> bool {
        use tauri::Manager;
        app.try_state::<crate::player::Player>()
            .map(|p| p.peek().playing)
            .unwrap_or(false)
    }

    /// 上一次看到的「当前输出口」，形如 `Speaker#BuiltInSpeakerDevice`。
    ///
    /// 只干一件事：识别**假的路由丢失**（见 `observe_route_changes` 里 reason=2 的注释）。
    /// 拔耳机 / 蓝牙断开这类真事件，输出口一定会变；建会话时的回声则不会。
    #[cfg(target_os = "ios")]
    static LAST_OUT: Mutex<Option<String>> = Mutex::new(None);

    /// 上一次「没读到别的音频」的时刻（`try_end_interruption` 的双拍判据）。
    ///
    /// `None` = 刚读到有人在放，计数作废；`Some(t)` = 从 t 开始安静，下一次
    /// 采样距它够久才认「真的静了」。
    #[cfg(target_os = "ios")]
    static OTHER_SILENT: Mutex<Option<std::time::Instant>> = Mutex::new(None);

    /// 读当前第一条输出口（`portType#UID`）。读不到返回 None。
    #[cfg(target_os = "ios")]
    unsafe fn current_out() -> Option<String> {
        let session_cls = cls("AVAudioSession")?;
        let sess: *mut AnyObject = objc2::msg_send![session_cls, sharedInstance];
        if sess.is_null() {
            return None;
        }
        let route: *mut AnyObject = objc2::msg_send![sess, currentRoute];
        if route.is_null() {
            return None;
        }
        let outs: *mut AnyObject = objc2::msg_send![route, outputs];
        if outs.is_null() {
            return None;
        }
        let n: usize = objc2::msg_send![outs, count];
        if n == 0 {
            return None;
        }
        let port: *mut AnyObject = objc2::msg_send![outs, objectAtIndex: 0usize];
        if port.is_null() {
            return None;
        }
        let read = |obj: *mut AnyObject| -> String {
            if obj.is_null() {
                return String::new();
            }
            let p: *const std::ffi::c_char = objc2::msg_send![obj, UTF8String];
            if p.is_null() {
                return String::new();
            }
            std::ffi::CStr::from_ptr(p).to_string_lossy().to_string()
        };
        let ty = read(objc2::msg_send![port, portType]);
        let uid = read(objc2::msg_send![port, UID]);
        Some(format!("{ty}#{uid}"))
    }

    /// 记一笔当前输出口（建会话之后、每次路由变化之后调）。
    #[cfg(target_os = "ios")]
    unsafe fn snapshot_out() {
        if let Some(o) = current_out() {
            if let Ok(mut g) = LAST_OUT.lock() {
                *g = Some(o);
            }
        }
    }

    #[cfg(target_os = "ios")]
    fn observe_route_changes(app: &AppHandle) {
        use tauri::Manager;
        use std::ptr::NonNull;
        use std::sync::atomic::Ordering as O;
        unsafe {
            let center: *mut AnyObject =
                objc2::msg_send![class!(NSNotificationCenter), defaultCenter];
            if center.is_null() {
                return;
            }
            /*
             * 先给「当前输出口」立个基准：`init` 里刚配好的会话就是这一份。
             * 没有基准，下面 reason=2 的「同一个口 = 假丢失」判断就会因为 prev
             * 为空而全部落空，等于没修。
             */
            snapshot_out();
            /* 一、输出路由变了：拔耳机 / 蓝牙断开 / 蓝牙重连 */
            let name = ns("AVAudioSessionRouteChangeNotification");
            let app2 = app.clone();
            let block = block2::StackBlock::new(move |note: NonNull<AnyObject>| {
                unsafe {
                    let user: *mut AnyObject = objc2::msg_send![note.as_ptr(), userInfo];
                    if user.is_null() {
                        return;
                    }
                    let k = ns("AVAudioSessionRouteChangeReasonKey");
                    let v: *mut AnyObject = objc2::msg_send![user, objectForKey: &*k];
                    if v.is_null() {
                        return;
                    }
                    let reason: usize = objc2::msg_send![v, unsignedIntegerValue];
                    match reason {
                        // NewDeviceAvailable：耳机 / 蓝牙回来了
                        1 => {
                            let _ = setup_audio_session();
                            snapshot_out();
                            if ROUTE_RESUME.swap(false, O::SeqCst) && !other_audio_playing() {
                                log_route(&app2, "route back -> resume");
                                dispatch(&app2, "play", None);
                            }
                        }
                        // OldDeviceUnavailable：拔掉 / 断开
                        2 => {
                            /*
                             * **先排掉「假丢失」。**
                             *
                             * 冷启动那一刻系统也会补发一条 reason=2：上一轮进程的
                             * 会话刚被销毁，这一轮的会话一激活就看到「输出口变过」。
                             * 2026-12-03 11:00 的 app.log 就是这么开场的——
                             * 刚开始播 0.2 秒，`[route] route lost -> pause`，
                             * 用户得再点一次播放（点完还走了「重建流」）。
                             *
                             * 判据：当前输出口和上一次记账是不是同一个。同一个就说明
                             * 什么都没拔，这条通知是重建会话的回声；真拔耳机 / 蓝牙断开
                             * 一定是从「耳机」变成「外放」，不会相等。
                             */
                            let now_out = current_out();
                            let prev_out = LAST_OUT.lock().ok().and_then(|g| g.clone());
                            /*
                             * 两种都不是「真的拔了」：
                             *   · 输出口没变 —— 建会话的回声（见上面 2026-12-03 11:00 那次）；
                             *   · **上一次没记上** —— init 时路由还没定，基准是空的。
                             *
                             * 后者是 2026-12-03 21:00 那一场：冷启动后第 9 秒，
                             * `snapshot_out()` 拿到的是 None（会话刚激活、输出口未定），
                             * 用户一点播放，系统随即补发一条 reason=2，`now_out` 这时是
                             * `Speaker#…`、`prev_out` 是 None，两者不相等 → 被当成「拔了耳机」，
                             * 刚起播 0.2 秒的歌当场暂停，用户还得再点一次（点完还走重建流）。
                             *
                             * 没有对照物就没有证据。宁可让旧声音多响一秒，也不无端掐断。
                             */
                            let same_out = match (&now_out, &prev_out) {
                                (Some(a), Some(b)) => a == b,
                                _ => prev_out.is_none(),
                            };
                            if now_out.is_some() && same_out {
                                log_route(
                                    &app2,
                                    &format!(
                                        "route lost ignored ({})",
                                        if prev_out.is_none() {
                                            "no baseline yet".to_string()
                                        } else {
                                            format!("same output {}", now_out.as_deref().unwrap_or(""))
                                        }
                                    ),
                                );
                            } else if was_playing(&app2) {
                                /*
                                 * 顺序要紧：`dispatch("pause")` 里会清掉这份意图
                                 * （它同时也是「用户按了暂停」那条路），所以先暂停、
                                 * 再把「回来要接着放」写上去。
                                 */
                                log_route(&app2, "route lost -> pause (will resume)");
                                dispatch(&app2, "pause", None);
                                ROUTE_RESUME.store(true, O::SeqCst);
                            }
                            if let Ok(mut g) = LAST_OUT.lock() {
                                *g = now_out;
                            }
                        }
                        _ => {
                            snapshot_out();
                        }
                    }
                }
            });
            let _: Retained<AnyObject> = objc2::msg_send![
                center,
                addObserverForName: &*name,
                object: std::ptr::null_mut::<AnyObject>(),
                queue: std::ptr::null_mut::<AnyObject>(),
                usingBlock: &block
            ];

            /*
             * 二、音频服务被系统重启（来电 / 长时间占用之后）。
             *
             * 这一下会把我们配好的 category 和已激活的会话全部抹掉，而且
             * **不会**再发中断结束通知。不重新配一遍，后面就是「在播但没声音」。
             */
            let reset = ns("AVAudioSessionMediaServicesWereResetNotification");
            let app3 = app.clone();
            let reset_block = block2::StackBlock::new(move |_note: NonNull<AnyObject>| {
                unsafe {
                    let Some(p) = app3.try_state::<crate::player::Player>() else { return };
                    p.mark_audio_interrupted();
                    let state = p.peek();
                    if state.playing && state.want && !other_audio_playing() {
                        let _ = setup_audio_session();
                        log_route(&app3, "media services reset -> rebuild");
                        p.note_interruption(true);
                        if let Some(ticket) = p.take_interruption() {
                            p.recover_interruption(ticket);
                        }
                    }
                }
            });
            let _: Retained<AnyObject> = objc2::msg_send![
                center,
                addObserverForName: &*reset,
                object: std::ptr::null_mut::<AnyObject>(),
                queue: std::ptr::null_mut::<AnyObject>(),
                usingBlock: &reset_block
            ];
        }
    }

    #[cfg(target_os = "ios")]
    fn log_route(app: &AppHandle, msg: &str) {
        crate::append_log(app, &format!("[route] {msg}"));
    }

    /* ---------------- 锁屏按钮 → 播放器 ---------------- */

    /// 上一次推给系统的 Now Playing 内容（不含播放状态）。
    ///
    /// 存在的唯一理由：锁屏/控制中心按下播放暂停之后，要在**这一次回调里**就把
    /// 状态翻过来重新推一遍。前端那条 `smtc_update` 得等 React 的 effect 跑起来，
    /// App 在后台被挂起时可能几十秒都不来——那段时间锁屏上的键和实际状态对不上，
    /// 用户看到的就是「明明在放，锁屏还画着 ▶」（2026-11-23 反馈）。
    static LAST: std::sync::Mutex<Option<LastInfo>> = std::sync::Mutex::new(None);

    /// 最近一次真正写进 `MPNowPlayingInfoCenter` 的播放态（-1 = 卡还没写过/已撤）。
    ///
    /// 250ms 的对表线程（lib.rs）拿它跟引擎真值比：不一致就 `reapply` 重推一次。
    /// 为什么需要它：卡片有三个写入口（前端的 `smtc_update`、锁屏按键那条
    /// `dispatch`、原生接歌的 `card_for_parts`），任何一处推错，系统那张卡
    /// 就会一直错到下一次状态变化——后台 JS 冻着时尤其明显（用户 2026-11-28
    /// 第二次报「灵动岛和通知栏的播放暂停不同步」）。
    static PUSHED: std::sync::atomic::AtomicI8 = std::sync::atomic::AtomicI8::new(-1);

    pub fn pushed_playing() -> i8 {
        PUSHED.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// 上一次把卡摆好的时刻。
    ///
    /// 系统卡只在切歌 / 暂停 / 拖进度时收到新的已播秒数，中间那段**理论上**靠
    /// `MPNowPlayingInfoPropertyPlaybackRate` 由系统自己往后走。**实测 iOS 18.7
    /// 上它不走**：2026-12-05 用户报「播了两分多，锁屏才走四五秒」，日志里进后台
    /// 时推的是 `pos=3.5/144`，之后 136 秒一条 apply 都没有——卡就钉在 3.5 秒，
    /// 直到打开 App 才重新推一次。
    ///
    /// 注意：**不能靠「引擎位置 − 推算位置」来发现这件事**。引擎本来就在按 1 倍速
    /// 播，推算值也按 1 倍速涨，两边永远同步——差值恒 ≈0，而卡其实是冻住的。
    /// 系统又不肯把「卡上现在显示到哪」读出来（`nowPlayingInfo` 返回的是我们写进去
    /// 的原始值），所以只能固定节奏喂：250ms 对表线程看到距上次推送超过 1 秒就重推
    /// 一次，位置取引擎真值。喂得越勤，卡上越准，且不依赖系统那套推算。
    static PUSH_AT: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

    /// 距上次把卡摆好过了多少秒。`None`（卡还没写过 / 已撤）返回 0，
    /// 调用方据此什么都不做。
    pub fn card_age() -> f64 {
        let Ok(g) = PUSH_AT.lock() else { return 0.0 };
        match *g {
            Some(at) => at.elapsed().as_secs_f64(),
            None => 0.0,
        }
    }

    /// 锁屏卡上现在摆的是第几句歌词（`-1` = 没歌词）。
    ///
    /// 心跳拿它判「换句了没有」：换了就立刻重推，不等那 1 秒的进度节拍。
    /// 一句通常 3~5 秒，压在 1 秒节拍上最多慢 1 秒——大字卡上肉眼可见。
    static LYRIC_IDX: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(-1);

    /// 换句了就返回 true（顺手把记账更新成新的一句）。
    ///
    /// 只在「歌词真的换了」时为真：每句一次 + 原来每秒一次的进度心跳，
    /// 合计 1.2~1.3 次/秒，仍然在系统愿意接收的频率内。
    pub fn lyric_turn(pos: f64) -> bool {
        let (i, _) = crate::ios_media::line_now(pos);
        LYRIC_IDX.swap(i, std::sync::atomic::Ordering::Relaxed) != i
    }

    /// 心跳的静默期（`Some` = 到这个时刻之前都不许喂）。
    ///
    /// 只在「用户正在锁屏上拖进度条」时立起来：拖动过程中系统是按用户的手画拇指，
    /// 这时候把引擎位置推过去，拇指就会被拽回来。见 `dispatch` 的 `"seek"` 分支。
    static HOLD: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

    pub fn hold(secs: f64) {
        if let Ok(mut g) = HOLD.lock() {
            *g = Some(std::time::Instant::now() + std::time::Duration::from_secs_f64(secs));
        }
    }

    pub fn card_held() -> bool {
        let Ok(g) = HOLD.lock() else { return false };
        match *g {
            Some(t) => std::time::Instant::now() < t,
            None => false,
        }
    }

    /// 记下「换歌之前引擎播的是哪一首」，心跳拿它判「引擎换过去了没有」。
    ///
    /// 为什么需要它（2026-12-05 用户报「锁屏点下一首，系统播放条上的进度条
    /// 不会立马归零」）：换歌那一刻 `card_for_parts` 已经把卡推成 0 秒，可引擎
    /// 手里还是**上一首**（取链要 1~9 秒，旧歌继续响）。250ms 对表线程每秒取
    /// `state_lite()` 补一次进度，取到的就是旧歌的 68.8 秒 —— 刚归零的卡又被
    /// 推回 68.8，用户看到的就是「点了下一首，进度条还停在上一首的位置」。
    ///
    /// 记号里存的是**旧**下标：引擎还停在那儿 = 位置不可信，别喂；引擎换了
    /// （不管换成目标还是用户另点的）就解封，恢复正常对表。
    static PENDING: std::sync::Mutex<Option<(usize, std::time::Instant)>> =
        std::sync::Mutex::new(None);

    /// 换歌开始：`cur` = 此刻引擎还在播的那一首（不是目标下标）。
    pub fn mark_pending(cur: usize) {
        if let Ok(mut g) = PENDING.lock() {
            *g = Some((cur, std::time::Instant::now()));
        }
    }

    /// 心跳问一句「现在能不能喂位置」。`cur` = 引擎此刻播的下标。
    ///
    ///   · 还是换歌前那一首 → true（别喂，卡停在刚推的 0）；
    ///   · 引擎已经换过去了 → 解封，返回 false（新的位置就是新歌的，可以喂）；
    ///   · 30 秒还没换（取链卡死、整轮全废）→ 解封，让心跳把真值推上去，
    ///     不能因为这枚记号把卡永久冻在 0 秒上。
    pub fn card_pending_for(cur: usize) -> bool {
        let Ok(mut g) = PENDING.lock() else { return false };
        match *g {
            Some((base, at)) => {
                if cur == base && at.elapsed().as_secs_f64() < 30.0 {
                    return true;
                }
                *g = None;
                false
            }
            None => false,
        }
    }

    /// 这一轮换歌收尾（接上了 / 全废了）：解封，心跳恢复推真值。
    pub fn clear_pending() {
        if let Ok(mut g) = PENDING.lock() {
            *g = None;
        }
    }

    /// `refetch_cover` 补完封面后要用原生真值重推，而那条路径只有 `AppHandle` 能取到。
    /// 在 `init` 里存一份（Now Playing 是进程级的，一个进程一个句柄就够）。
    static APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

    #[derive(Clone)]
    struct LastInfo {
        /// 这条元信息的「代」。每次**显式**推送（`apply`）自增；
        /// `reapply` 只沿用旧代、并在推之前核对它还新不新（见 `apply_inner`）。
        seq: u64,
        title: String,
        artist: String,
        album: String,
        cover: String,
        fav: bool,
    }

    /// 「元信息代数」。存在的唯一理由：让**重推旧元信息**永远压不掉刚推上来的新歌。
    ///
    /// 2026-12-05 用户报「锁屏按下一曲，音频是下一首了，歌名还是旧的那首」。
    /// 日志里同一秒内两条：`apply "遇见"`（前端推的新歌）和
    /// `apply "告死鸟" playing=true pos=0.5/210`（250ms 对表线程的 `reapply`：
    /// 它读的是**旧** LAST，却带着新歌的时长）。两条跑在不同线程上，谁最后写
    /// `MPNowPlayingInfoCenter` 谁赢——旧名一旦赢了，还把 LAST 也写回旧名，
    /// 之后每一次对表都在维护这个错误，卡片就永远不换。
    static META_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    /// 「这首歌收没收藏」的小抄本：键 = 「歌名 \u{1} 歌手」，值 = 收藏态。
    ///
    /// 系统的 ♡ 是**原生写的**（`likeCommand.isActive`，见 `set_like`），而收藏
    /// 列表只有前端有一份。以前原生自己接歌（曲终自动接 / 锁屏点下一首）推卡时
    /// 一律填「没收藏」，于是那一颗心就被抹成空心——用户在 App 里明明收藏过，
    /// 锁屏上却是空的（2026-12-05 实报：「收藏状态和应用里的不一致，切歌再切回来
    /// 收藏状态就消失了」）。
    ///
    /// 前端每次推卡都带着当时的收藏态，这里按歌名+歌手记一份；原生推卡时先查
    /// 抄本，查不到才用表里带来的默认值。键用「歌名+歌手」是因为原生自己接歌
    /// 时手里只有这两个字段（预告表 / 原料链都不带 id）。
    static FAV_MEMO: std::sync::Mutex<Option<std::collections::HashMap<String, bool>>> =
        std::sync::Mutex::new(None);

    /// 抄本的键：歌名 + 歌手。
    pub(super) fn fav_key(title: &str, artist: &str) -> String {
        format!("{}\u{1}{}", title.trim(), artist.trim())
    }

    /// 查「这首歌收没收藏」。`None` = 从没见过（调用方用自己的默认值）。
    pub(super) fn fav_memo(title: &str, artist: &str) -> Option<bool> {
        let key = fav_key(title, artist);
        let Ok(g) = FAV_MEMO.lock() else { return None };
        g.as_ref().and_then(|m| m.get(&key).copied())
    }

    /// 把前端推来的收藏态记进抄本（每次推卡都记，覆盖旧的）。
    fn remember_fav(title: &str, artist: &str, fav: bool) {
        let key = fav_key(title, artist);
        let Ok(mut g) = FAV_MEMO.lock() else { return };
        let m = g.get_or_insert_with(std::collections::HashMap::new);
        /* 只留最近的两百首：抄本是给「刚播过的歌」兜底的，不是收藏库 */
        if m.len() > 200 {
            m.clear();
        }
        m.insert(key, fav);
    }

    /// 只翻播放状态，元信息沿用上一次推的。
    ///
    /// `pos` / `dur` 由调用方按**此刻**的快照给：暂停那一刻的 position 才是
    /// 系统该停住的位置，拿上一次推送里的旧值会让进度条往回跳。
    pub fn reapply(playing: bool, pos: f64, dur: f64) {
        /*
         * 先把要用的四个字符串抄出来，**显式扔掉这把锁**再调 apply：
         * apply 里还会再锁一次 LAST，`std::sync::Mutex` 不可重入，
         * 拿着锁进去就是死锁（整个 App 卡在锁屏按下播放那一下）。
         */
        let snap = {
            let Ok(g) = LAST.lock() else { return };
            g.as_ref().map(|x| {
                (
                    x.seq,
                    x.title.clone(),
                    x.artist.clone(),
                    x.album.clone(),
                    x.cover.clone(),
                    x.fav,
                )
            })
        };
        let Some((seq, title, artist, album, cover, fav)) = snap else { return };
        apply_inner(
            &title,
            &artist,
            &album,
            playing,
            &cover,
            pos,
            dur,
            fav,
            true,
            Some(seq),
        );
    }

    /// 只补进度、不写日志（1 秒一次的心跳用）。
    ///
    /// 与 `reapply` 的差别只有两处：`log_it = false`（后台每秒一行日志既占空间
    /// 又要写盘，`append_log` 是同步 write），以及语义上约定「只动进度」——
    /// 调用方保证 `playing` 和元信息没变。暂停时不要调：位置已经定住，推了也是
    /// 同一个值，白重建一次字典。
    pub fn reapply_quiet(playing: bool, pos: f64, dur: f64) {
        let snap = {
            let Ok(g) = LAST.lock() else { return };
            g.as_ref().map(|x| {
                (
                    x.seq,
                    x.title.clone(),
                    x.artist.clone(),
                    x.album.clone(),
                    x.cover.clone(),
                    x.fav,
                )
            })
        };
        let Some((seq, title, artist, album, cover, fav)) = snap else { return };
        apply_inner(
            &title,
            &artist,
            &album,
            playing,
            &cover,
            pos,
            dur,
            fav,
            false,
            Some(seq),
        );
    }

    /// 当前推给系统卡的歌名 / 歌手。灵动岛（Live Activity）心跳用，
    /// 元数据以系统卡这份为准（card_for / smtc_update 都从这里过）。
    pub fn last_meta() -> (String, String) {
        let Ok(g) = LAST.lock() else { return (String::new(), String::new()) };
        g.as_ref()
            .map(|x| (x.title.clone(), x.artist.clone()))
            .unwrap_or_else(|| (String::new(), String::new()))
    }

    /// 当前系统卡用的封面（网址或本地路径）。灵动岛心跳拿它换封面字节。
    pub fn last_cover() -> String {
        let Ok(g) = LAST.lock() else { return String::new() };
        g.as_ref().map(|x| x.cover.clone()).unwrap_or_default()
    }

    /// 把我们自己留在 `MPNowPlayingInfoCenter` 里的卡清掉（只影响本 App 的
    /// 那份，别的 App 占着的卡不受影响）。启动清残留 / 灵动岛胶囊压系统卡共用。
    fn clear_now_playing() {
        unsafe {
            if let Some(np_cls) = cls("MPNowPlayingInfoCenter") {
                let center: *mut AnyObject = objc2::msg_send![np_cls, defaultCenter];
                if !center.is_null() {
                    let nil: *mut AnyObject = std::ptr::null_mut();
                    let _: () = objc2::msg_send![center, setNowPlayingInfo: nil];
                }
            }
        }
    }

    /// 灵动岛开关刚打开时的即时撤卡：别等下一次 apply（切歌/暂停恢复才触发），
    /// 用户一开开关，岛旁边那颗 minimal 小黑点就该消失。
    /// **只在我们的 activity 真挂上了才撤**（`island::live()`）——没挂上还撤，
    /// 岛和锁屏就一起空。开关没开时是空操作（幂等，乱调无副作用）。
    pub fn suppress_now_playing() {
        if !crate::island::live() {
            return;
        }
        clear_now_playing();
        crate::player::log("smtc: now playing suppressed (island on)");
    }

    /// ♥ 的实心/空心（`likeCommand.isActive`）。类或命令拿不到时静默跳过。
    pub fn set_like(on: bool) {
        unsafe {
            let Some(center_cls) = cls("MPRemoteCommandCenter") else { return };
            /*
             * `sharedCommandCenter` 是单例，不可能返回 nil；而且 objc2 的
             * `Retained` 根本没有 `is_null()`（它是 NonNull 的包装）——
             * 写成 `center.is_null()` 就是一条编译错误，而这段只在 Apple
             * 上编译，本地 Windows 的 cargo check 完全看不见。
             * 「类拿不到」这件事已经由 `cls()` 的 Option 挡住了。
             */
            let center: Retained<AnyObject> = objc2::msg_send![center_cls, sharedCommandCenter];
            let cmd: *mut AnyObject = objc2::msg_send![&center, likeCommand];
            if cmd.is_null() {
                return;
            }
            let _: () = objc2::msg_send![cmd, setActive: on];
        }
    }

    /// 锁屏 / 控制中心 / 耳机按键的落地动作。
    ///
    /// 播放暂停都在 Rust 侧直接做——前端可能已被系统挂起，不能指望它。
    fn dispatch(app: &AppHandle, cmd: &str, pos: Option<f64>) {
        use tauri::Manager;
        crate::append_log(app, &format!("smtc.cmd {cmd}"));
        /*
         * 收画中画窗（桌面歌词）时，系统会把「终止 PiP 播放」也翻译成一条媒体
         * 命令发下来（pause / playpause）。这时候真去暂停，用户看到的就是
         * 「关桌面歌词 → 音乐跟着停」——2026-11-29 第四次实报。Swift 那道闸
         * 只管 delegate 回调，这条走的是 MPRemoteCommandCenter，只能在原生这
         * 一层拦（见 `ios_media::mark_pip_closing`）。
         */
        if matches!(cmd, "pause" | "playpause") && crate::ios_media::pip_closing() {
            crate::append_log(app, &format!("smtc.cmd {cmd} ignored (closing PiP)"));
            return;
        }
        let Some(p) = app.try_state::<crate::player::Player>() else {
            return;
        };
        let s = p.peek();
        // 「有没有歌」两个字段都得看：在线曲目的 track_path 恒为 None
        let has = s
            .track_path
            .as_deref()
            .map(|t| !t.is_empty())
            .unwrap_or(false)
            || s.track_url.as_deref().map(|t| !t.is_empty()).unwrap_or(false);
        if !has {
            /*
             * 没 track 不等于「用户按了也没用」。
             *
             * 2026-12-02 app.log：耳机暂停 → 耳机下一曲 → 前端正在给新歌取链
             * （原生还没有播放器 / sh.track 为空），这时用户按耳机 play，
             * 以前这里打一行 `no track` 就 return——意图没到前端，链取回来后
             * 也没人起播，用户听到的是「下一曲之后就放不出音乐了」。
             *
             * 安卓的 setPlayingInService 在「没有播放器 / 还没 prepared」时是
             * 把意图落账再交给前端走完整链路，不会吞。这里照做：play / playpause
             * 转成一条明确的 `hotkey://action → play` 交给前端（play 与 togglePlay
             * 分开：取链中不能再被当成「取消」）。pause 保持原样——本来就没在响。
             *
             * 桌面 SMTC 与 iOS 系统卡共用这个 dispatch，两端一起受益。
             */
            if matches!(cmd, "play" | "playpause") {
                crate::append_log(app, &format!("smtc.cmd {cmd} no track -> forward play"));
                let _ = app.emit(
                    "hotkey://action",
                    serde_json::json!({ "id": "play", "source": "smtc" }),
                );
            } else {
                crate::append_log(app, &format!("smtc.cmd ignored ({cmd}): no track"));
            }
            return;
        }
        match cmd {
            "play" => {
                /*
                 * `s.playing` 可能是假值：iOS 中断时系统把 AudioUnit 停了，
                 * 我们这边的 `playing` 未必已经翻面。只看它就跳过 resume，
                 * 用户听到的是「按了播放，一声没有」。所以「被打断过」也算
                 * 需要走一遍 resume（它会自己改走重建流）。
                 */
                if !s.playing || p.interrupted() {
                    /*
                     * `resume()` 的返回值 = 「原生手里到底有没有播放器」。
                     *
                     * 中断恢复（来电挂断、语音条播完）恰好撞上取链 / 加载失败时，
                     * 原生没有可 resume 的对象，这一步是**静默空操作**——用户看到
                     * 系统卡显示在播、耳机里一点声没有。这种情形交给前端重走一遍
                     * 加载（`play` 不是 toggle，取链中不会被当成取消）。
                     */
                    if !p.resume() {
                        crate::append_log(app, "smtc.cmd play -> no sink, forward to frontend");
                        let _ = app.emit(
                            "hotkey://action",
                            serde_json::json!({ "id": "play", "source": "smtc" }),
                        );
                    }
                }
                /* 当场把状态推回系统：不等前端那条，见 LAST 的注释 */
                reapply(true, s.position, s.duration);
            }
            "pause" => {
                // 系统让路后 playing 已经是 false，仍需取消待执行的恢复。
                p.pause();
                /* 用户自己停的：「耳机回来接着放」这份意图作废 */
                clear_route_intent();
                reapply(false, s.position, s.duration);
            }
            "playpause" => {
                /*
                 * 「在播」这个判断要打折扣：拔耳机 / 被打断之后 `s.playing` 仍是
                 * true，可声音早就没了。这时候用户按一下耳机键，本意是「放」，
                 * 照 `s.playing` 判就会再暂停一次——用户按两下都没声
                 * （2026-12-05 用户报「系统显示在播、就是没音乐」）。
                 */
                if s.playing && !p.interrupted() {
                    p.pause();
                    clear_route_intent();
                    reapply(false, s.position, s.duration);
                } else {
                    p.resume();
                    reapply(true, s.position, s.duration);
                }
            }
            /*
             * 收藏：收藏列表只有前端有一份。
             * 锁屏那颗 ♥ 是系统画的（见 init 里的 likeCommand），状态没法由我们
             * 染成实心，所以「有没有收上」由前端弹一条 toast 交代。
             */
            "fav" => {
                let _ = app.emit(
                    "hotkey://action",
                    serde_json::json!({ "id": "fav", "source": "smtc" }),
                );
            }
            "next" | "prev" => {
                /* 用户切歌意图：清熔断冷却（同 Player::resume 的注释，2026-12-14） */
                crate::srchost::clear_health_cooldown();
                /* 后台 / 窗口收起：前端接不住时原生自己接（见 `next_prev_native`） */
                if next_prev_native(app, cmd) {
                    return;
                }
                let _ = app.emit(
                    "hotkey://action",
                    serde_json::json!({ "id": cmd, "source": "smtc" }),
                );
            }
            "seek" => {
                if let Some(t) = pos {
                    let dur = s.duration;
                    let target = if dur > 0.0 {
                        t.clamp(0.0, dur)
                    } else {
                        t.max(0.0)
                    };
                    /*
                     * 用户正在锁屏上拖进度条：接下来 3 秒别让「1 秒一喂」的心跳
                     * 把拇指拽回引擎位置。拖动的过程中系统是按自己的值画拇指的，
                     * 这时候推一次真值，用户看到的就是「拖不动 / 一直弹回」。
                     * 松手后 3 秒心跳自然恢复，位置也就对齐了。
                     */
                    hold(3.0);
                    p.seek(target);
                    // 立刻通知前端把进度条挪过去：它的 2s 看门狗最终也会纠，
                    // 但拖着锁屏进度条、回到 App 看到条子弹回原处，很难解释。
                    let _ = app.emit("media://seek", serde_json::json!({ "position": target }));
                }
            }
            other => {
                crate::append_log(app, &format!("smtc.cmd unknown {other}"));
            }
        }

        /*
         * 命令都是**异步落地**的：暂停要先淡出（几百毫秒），resume 要等音频
         * 线程把 sink 拉起来，取链失败时甚至根本不会变成「在播」。上面那几条
         * `reapply(true/false, …)` 推的是「我以为结果会是什么」，不是真值——
         * 一旦命令没成，卡片就停在错的状态，直到下一次状态变化才有人来改。
         * 600ms 后按 `state_lite()` 再推一次，把这条缝补上。
         * （250ms 广播线程里的对表也能纠，但那是 3 拍 ≈750ms 且只比「推过的
         * 值」，遇到卡片被系统乐观改过的情形看不见；这里直接写真值，最稳。）
         */
        if matches!(cmd, "play" | "pause" | "playpause") {
            let h = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(600));
                if let Some(p) = h.try_state::<crate::player::Player>() {
                    let (_, playing, pos, dur) = p.state_lite();
                    reapply(playing, pos, dur);
                }
            });
        }
    }

    /* ---------------- Now Playing 卡片 ---------------- */

    /// 封面文件字节的一格缓存（只留最后一张）。
    ///
    /// 系统卡的进度现在 1 秒喂一次（见 `PUSH_AT` 的注释），每次都重新
    /// `fs::read` 一个几十到几百 KB 的 jpg 纯属白烧磁盘——后台更不该这么干。
    /// 只缓存最近一张：切歌时自然换掉，占用上限就是一张封面的体积。
    static ART_BYTES: std::sync::Mutex<Option<(String, std::sync::Arc<Vec<u8>>)>> =
        std::sync::Mutex::new(None);

    fn artwork_bytes(local: &str) -> Option<std::sync::Arc<Vec<u8>>> {
        if let Ok(g) = ART_BYTES.lock() {
            if let Some((p, b)) = g.as_ref() {
                /* 用 `as_str()` / `Arc::clone`：`==` 和 `.clone()` 在 `&String`、
                   `&Arc<_>` 上会走「引用自身的 Clone」，写清楚免得踩那个坑 */
                if p.as_str() == local {
                    return Some(std::sync::Arc::clone(b));
                }
            }
        }
        let bytes = std::fs::read(local).ok()?;
        if bytes.is_empty() || bytes.len() > 8 * 1024 * 1024 {
            return None;
        }
        let arc = std::sync::Arc::new(bytes);
        if let Ok(mut g) = ART_BYTES.lock() {
            *g = Some((local.to_string(), std::sync::Arc::clone(&arc)));
        }
        Some(arc)
    }

    // macOS 的 NSSize 是 CGSize 的别名，两个 CGFloat 在支持的架构上均为 f64。
    #[cfg(target_os = "macos")]
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct ArtworkSize { width: f64, height: f64 }

    #[cfg(target_os = "macos")]
    unsafe impl objc2::Encode for ArtworkSize {
        const ENCODING: objc2::Encoding = objc2::Encoding::Struct(
            "CGSize", &[objc2::Encoding::Double, objc2::Encoding::Double],
        );
    }

    /// 封面 → MPMediaItemArtwork。
    ///
    /// 吃本地文件路径，也吃**已经下载过**的封面网址（见 `coverart::lookup`）：
    /// 原生接歌时会把封面拉下来落盘，前端随后推 meta 用的是同一个网址，
    /// 这里能直接命中那份文件——否则打开 App 的那一刻图会被「无封面」覆盖掉，
    /// 用户看到的就是「切歌后好不容易出来的封面又没了」。
    /// 网络地址一律**不在这里下载**：同步路径上等不了网络，宁可维持现状。
    fn artwork(path: &str) -> Option<Retained<AnyObject>> {
        use objc2::rc::Allocated;
        if path.is_empty() {
            return None;
        }
        let local = if path.contains("://") {
            crate::coverart::lookup(path)?.path
        } else {
            path.to_string()
        };
        let bytes = artwork_bytes(&local)?;
        unsafe {
            /*
             * dataWithBytes: / imageWithData: 都是「无方法族」——返回 autoreleased，
             * objc2 会自动 retain 一次，Retained 析构时正好抵掉。
             * alloc + init 则不同：init 会**吃掉** alloc 的所有权，所以 alloc 的
             * 结果必须是 Allocated 而不是 Retained，否则两份所有权指向同一块内存，
             * 析构两次直接崩。
             */
            let data: Retained<AnyObject> = objc2::msg_send![
                class!(NSData),
                dataWithBytes: bytes.as_ptr(),
                length: bytes.len()
            ];
            let art_class = cls("MPMediaItemArtwork")?;
            #[cfg(target_os = "ios")]
            {
                let img: Option<Retained<AnyObject>> =
                    objc2::msg_send![class!(UIImage), imageWithData: &*data];
                let img = img?;
                let alloc: Allocated<AnyObject> = objc2::msg_send![art_class, alloc];
                objc2::msg_send![alloc, initWithImage: &*img]
            }
            #[cfg(target_os = "macos")]
            {
                let supported: bool = objc2::msg_send![art_class,
                    instancesRespondToSelector: objc2::sel!(initWithBoundsSize:requestHandler:)];
                if !supported { return None; }
                let alloc: Allocated<AnyObject> = objc2::msg_send![cls("NSImage")?, alloc];
                let img: Option<Retained<AnyObject>> = objc2::msg_send![alloc, initWithData: &*data];
                let img = img?;
                let valid: bool = objc2::msg_send![&*img, isValid];
                if !valid { return None; }
                let size: ArtworkSize = objc2::msg_send![&*img, size];
                if !size.width.is_finite() || !size.height.is_finite()
                    || size.width <= 0.0 || size.height <= 0.0
                {
                    return None;
                }
                // MediaPlayer 会复制 block，随它持有 NSImage，回调返回 +0 对象。
                let handler = block2::StackBlock::new(move |_: ArtworkSize| {
                    Retained::autorelease_return(img.clone())
                });
                let alloc: Allocated<AnyObject> = objc2::msg_send![art_class, alloc];
                objc2::msg_send![alloc, initWithBoundsSize: size, requestHandler: &handler]
            }
        }
    }

    /// 远程封面在本地还没有（`artwork()` 只认已落盘那份，绝不下载）。
    fn cover_missing_on_disk(cover: &str) -> bool {
        let remote = cover.starts_with("http://") || cover.starts_with("https://");
        remote && crate::coverart::lookup(cover).is_none()
    }

    /// 后台把封面下下来，成功后按最后一次 meta 重推整张卡。
    ///
    /// 为什么必须重推而不是只改图：`MPNowPlayingInfoCenter` 是整份覆盖的，
    /// 只有再走一次 `apply`（`reapply` 用 LAST 里的元信息）才会带上前一次
    /// 拿不到的那张 `artwork`。
    ///
    /// **失败必须能重试**（2026-12-04 用户报「息屏亮屏后封面不显示」）：
    /// 原生接歌那一刻在后台，iOS 会把后台网络掐掉，第一次下载经常失败。
    /// 以前这里用 `HashSet` 把网址永久标记成「试过了」，于是一首歌唱到底都不会
    /// 再补 —— 用户只能重新打开 App（前端推本地路径）才有封面。
    /// 现在记「上次尝试的时刻 + 失败次数」：60 秒后允许再试，连失 4 次才放弃
    /// （真·坏链接不会无限起线程）。
    fn refetch_cover(cover: &str, playing: bool, pos: f64, dur: f64) {
        use std::collections::HashMap;
        use std::sync::{Mutex, OnceLock};
        const RETRY_GAP_MS: u64 = 60_000;
        const MAX_FAILS: u32 = 4;
        static TRIED: OnceLock<Mutex<HashMap<String, (u64, u32)>>> = OnceLock::new();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let set = TRIED.get_or_init(|| Mutex::new(HashMap::new()));
        {
            let Ok(mut g) = set.lock() else { return };
            match g.get(cover) {
                /* 刚试过、还没到重试窗口：这一次跳过 */
                Some((at, _)) if now.saturating_sub(*at) < RETRY_GAP_MS => return,
                Some((_, fails)) if *fails >= MAX_FAILS => return,
                _ => {}
            }
            if g.len() > 128 {
                g.clear();
            }
            /* 先记「正在试」，避免同一帧里连开好几个线程 */
            let fails = g.get(cover).map(|(_, f)| *f).unwrap_or(0);
            g.insert(cover.to_string(), (now, fails + 1));
        }
        let url = cover.to_string();
        std::thread::spawn(move || {
            let ok = crate::coverart::resolve(&url).is_some();
            crate::player::log(&format!("smtc: cover prefetch {}", if ok { "ok" } else { "fail" }));
            if ok {
                /*
                 * 重推用**此刻的引擎真值**，不要用调用方传进来的那一组。
                 *
                 * 换歌那一刻传进来的是 0（`card_for_parts` 刚把卡归零），而封面
                 * 下载要一两秒——这期间新歌早就在响了，拿 0 重推会把进度条拽回
                 * 起点（用户看到「进度条自己往回跳」）。暂停态同理：旧 `playing`
                 * 会把卡片画成在播。
                 */
                let (pl, ps, du) = APP
                    .get()
                    .and_then(|a| {
                        use tauri::Manager;
                        a.try_state::<crate::player::Player>()
                            .map(|p| {
                                let l = p.state_lite();
                                (l.1, l.2, l.3)
                            })
                    })
                    .unwrap_or((playing, pos, dur));
                reapply(pl, ps, if du > 0.0 { du } else { dur });
            }
        });
    }

    /// 回到前台时补一次封面。
    ///
    /// 息屏期间原生接的那几首，封面下载很可能全失败（后台网络被掐），
    /// 卡片上于是没有图。用户亮屏但不打开 App 时，这是唯一能自救的时机
    /// —— 只对**当前这一首**试一次，不扫历史。
    pub fn refetch_current_cover(app: &AppHandle) {
        let (pos, dur) = {
            use tauri::Manager;
            app.try_state::<crate::player::Player>()
                .map(|pl| {
                    let l = pl.state_lite();
                    (l.2, l.3)
                })
                .unwrap_or((0.0, 0.0))
        };
        let Some((cover, playing)) = LAST.lock().ok().and_then(|g| {
            g.as_ref()
                .map(|i| (i.cover.clone(), PUSHED.load(std::sync::atomic::Ordering::Relaxed) == 1))
        }) else {
            return;
        };
        if cover.is_empty() || !cover_missing_on_disk(&cover) {
            return;
        }
        crate::player::log(&format!("smtc: cover retry on foreground {}", cover));
        /*
         * 位置/时长取**原生真值**，不能填 0：`reapply` 把 pos/dur 原样交给
         * `apply`，填 0 会让进度条归零、时长那一格消失——「补封面」不该顺手
         * 把进度打回去。
         */
        refetch_cover(&cover, playing, pos, dur);
    }

    /// 一次性把远控命令挂到共享命令中心。
    /// 每个块内捕获自己的 AppHandle，效果与 Windows 完全同形。
    pub fn init(app: &AppHandle) -> Result<(), String> {
        if INSTALLED.get().is_some() {
            return Ok(());
        }
        /* 补封面那条后台线程要按真值重推，见 `APP` 的注释 */
        let _ = APP.set(app.clone());
        /*
         * iOS 的三件前置：配音频会话、注册中断观察、接管远控事件。
         * MediaPlayer / AVFoundation 两端都先拉进进程——`class!` 查不到类会 panic。
         */
        load_frameworks();
        #[cfg(target_os = "ios")]
        {
            setup_audio_session()?;
            unsafe { begin_remote_events() };
            observe_interruptions(app);
            observe_app_lifecycle(app);
            observe_route_changes(app);
            /*
             * 上一轮进程留在系统里的「正在播放」卡，iOS 会一直挂着（灵动岛 /
             * 锁屏 / 控制中心是同一张），直到别的 App 接管或我们自己清。
             * 冷启动这一刻引擎必然没在播，直接清掉——不然用户看到的就是
             * 「刚打开应用，灵动岛就显示在播（⏸ 键），实际没声音」（2026-11-29）。
             * 后面第一次 apply（点播放 / 切歌）会把卡按真值重新立起来。
             * 若启动是被「点系统卡进 App」拉起的：卡本来就是旧一轮的残留，
             * 清掉后由接管播放的路径重立，行为一致。
             */
            clear_now_playing();
            /* 不用 player::log：这一刻 LOG_DIR 还没就绪，会静默落进 eprintln */
            crate::append_log(app, "smtc: startup cleared stale now playing card");
        }

        unsafe {
            let Some(center_cls) = cls("MPRemoteCommandCenter") else {
                return Err("MPRemoteCommandCenter 不存在（MediaPlayer 未加载）".into());
            };
            let center: Retained<AnyObject> = objc2::msg_send![center_cls, sharedCommandCenter];
            let mut count = 0usize;

            /*
             * 每个命令都 setEnabled + 挂 handler。
             *
             * 为什么 play / pause 分开注册、还要再注册 toggle：
             *   · 控制中心和锁屏的按钮发的是明确的 play / pause；
             *   · 耳机线控单击发的是 togglePlayPause。
             * 只注册 toggle 会让控制中心的按钮在部分系统版本上变灰。
             */
            macro_rules! hook {
                ($sel:ident, $action:expr) => {{
                    let cmd: Retained<AnyObject> = objc2::msg_send![&center, $sel];
                    let _: () = objc2::msg_send![&cmd, setEnabled: true];
                    let app2 = app.clone();
                    let act: &'static str = $action;
                    // StackBlock：栈上构造，addTargetWithHandler 内部会拷贝持有，
                    // 不需要 Rust 侧再持引用（block2 0.6 已移除 Block::new）
                    let block = block2::StackBlock::new(
                        move |_e: std::ptr::NonNull<AnyObject>| -> i64 {
                            /*
                             * 记一行「这条命令是从 MPRemoteCommandCenter 来的」。
                             *
                             * `dispatch` 只打 `smtc.cmd pause`，分不清是系统卡、
                             * 耳机线控，还是别处转进来的（route 变化 / 中断）。
                             * 2026-12-02 22:00 那次「自动接歌后 12 秒被暂停」，
                             * 日志里只有 `smtc.cmd pause` 一行，查不出源头——
                             * 有了这一行，下次至少能确定是系统媒体命令。
                             */
                            crate::append_log(
                                &app2,
                                &format!("smtc.rcc {act} app={}", unsafe { app_state() }),
                            );
                            dispatch(&app2, act, None);
                            0
                        },
                    );
                    let _t: Retained<AnyObject> =
                        objc2::msg_send![&cmd, addTargetWithHandler: &block];
                    count += 1;
                }};
            }

            hook!(playCommand, "play");
            hook!(pauseCommand, "pause");
            hook!(togglePlayPauseCommand, "playpause");
            hook!(nextTrackCommand, "next");
            hook!(previousTrackCommand, "prev");
            /*
             * 收藏：iOS 的锁屏卡左侧那颗 ♥ 是系统画的，**只有启用了 likeCommand
             * 才会出现**——没启用时那格是空的（用户问「为什么别的 App 有收藏按钮，
             * 我们没有」，根因就在这一行缺失）。
             * macOS 上启用也不画任何东西（无系统媒体卡），同一个分支省得多一份 cfg。
             */
            #[cfg(target_os = "ios")]
            {
                hook!(likeCommand, "fav");
            }

            // 锁屏/控制中心拖进度条：事件对象自带 positionTime，单独接
            {
                let cmd: Retained<AnyObject> =
                    objc2::msg_send![&center, changePlaybackPositionCommand];
                let _: () = objc2::msg_send![&cmd, setEnabled: true];
                let app2 = app.clone();
                let block = block2::StackBlock::new(
                    move |evt: std::ptr::NonNull<AnyObject>| -> i64 {
                        let pos: f64 = objc2::msg_send![evt.as_ptr(), positionTime];
                        dispatch(&app2, "seek", Some(pos));
                        0
                    },
                );
                let _t: Retained<AnyObject> =
                    objc2::msg_send![&cmd, addTargetWithHandler: &block];
                count += 1;
            }

            if count == 0 {
                return Err("远控命令全部注册失败".into());
            }
            let _ = INSTALLED.set(());
        }
        Ok(())
    }

    /// 换歌 / 播放状态变化 / 拖进度：刷新 Now Playing 卡片。
    ///
    /// 进度**不能**只在这几个时机推一次。原来这里的注释写的是「系统拿『当前秒数 +
    /// 播放速率』自己走秒，比我们每秒写一次准」——前半句是设计意图，后半句在 iOS 18
    /// 上是错的：系统并不走，卡片会冻在推送那一刻（见 `PUSH_AT` 的注释，2026-12-05
    /// 用户报的「播了两分多、锁屏才走四五秒」）。现在由 250ms 对表线程按 1 秒的
    /// 节奏补推，走 `reapply_quiet` 那条不写日志的路。
    pub fn apply(
        title: &str,
        artist: &str,
        album: &str,
        playing: bool,
        cover: &str,
        position: f64,
        duration: f64,
        fav: bool,
    ) {
        apply_inner(
            title, artist, album, playing, cover, position, duration, fav, true, None,
        )
    }

    /// `expect_seq`：
    /// * `None` —— 这是**显式**推送（前端 / 原生接歌 / 锁屏按键），代次自增；
    /// * `Some(n)` —— 这是「沿用上一次元信息重推」（`reapply`），只在代次仍是
    ///   `n` 时才落地。中途有人推了新歌（代次变了）就作废，绝不能把旧歌名写回去。
    fn apply_inner(
        title: &str,
        artist: &str,
        album: &str,
        playing: bool,
        cover: &str,
        position: f64,
        duration: f64,
        fav: bool,
        log_it: bool,
        expect_seq: Option<u64>,
    ) {
        use std::sync::atomic::Ordering as O;
        let my_seq = match expect_seq {
            Some(n) => {
                if META_SEQ.load(O::SeqCst) != n {
                    return;
                }
                n
            }
            None => META_SEQ.fetch_add(1, O::SeqCst) + 1,
        };
        /*
         * 留痕：再出现「岛上/通知栏跟 App 不一致」时，先看这行——
         * `playing` 是**推过去的真值**，`pos` 是那一帧的进度。
         * 与 `card idx=… playing=…`（原生接歌）和 `smtc.cmd …`（锁屏按键）
         * 三条成对读，就能分清是没人推、还是推错了。
         */
        if log_it {
            crate::player::log(&format!(
                "smtc: apply \"{title}\" playing={playing} pos={position:.1}/{duration:.1}"
            ));
        }
        unsafe {
            /*
             * 这些对象是 autoreleased 的，而调用线程（Tauri 的命令线程）没有
             * autorelease pool。不在这里手动开一个，每切一首歌都会漏掉一份
             * 字典 + 一份 NSData，几百首之后就是几十兆。
             */
            let pool = objc_autoreleasePoolPush();

            /*
             * 队列空了 / 停止播放：把卡片彻底撤掉。
             * 不撤的话锁屏上会留一张没有歌名的空壳，点进去还占着「正在播放」的位置。
             */
            if title.is_empty() {
                /* 卡片都撤了，`reapply` 就没东西可翻状态：清掉 */
                if let Ok(mut g) = LAST.lock() {
                    *g = None;
                }
                PUSHED.store(-1, std::sync::atomic::Ordering::Relaxed);
                /* 卡都撤了，推算基准也没意义了 */
                if let Ok(mut g) = PUSH_AT.lock() {
                    *g = None;
                }
                /* 没有歌就没有「已收藏」：那颗 ♥ 得退回空心，否则下一首一开就是亮的 */
                set_like(false);
                if let Some(np_cls) = cls("MPNowPlayingInfoCenter") {
                    let center: *mut AnyObject = objc2::msg_send![np_cls, defaultCenter];
                    if !center.is_null() {
                        let nil: *mut AnyObject = std::ptr::null_mut();
                        let _: () = objc2::msg_send![center, setNowPlayingInfo: nil];
                    }
                }
                objc_autoreleasePoolPop(pool);
                return;
            }

            let info: Retained<AnyObject> =
                objc2::msg_send![class!(NSMutableDictionary), dictionaryWithCapacity: 7u64];
            macro_rules! put {
                ($k:expr, $v:expr) => {{
                    let k = ns($k);
                    let v: Retained<AnyObject> = $v;
                    let _: () = objc2::msg_send![&info, setObject: &*v, forKey: &*k];
                }};
            }

            /*
             * 键名必须用 MPMediaItemProperty* 的**真实值**（小写开头）。
             * 这里以前写的是 "Title" / "Artist" / "AlbumTitle"——那不是任何
             * 系统常量，字典照收，系统一个都不认：卡片上就只剩按钮没有歌名。
             *
             * ## 两行文字对调：第一行放歌词
             *
             * 系统卡只有两个文本位——`title`（第一行大字）和
             * `artist` + `albumTitle`（第二行小字，系统拼成「A - B」）。
             * 用户要的是「上面一行歌词、下面一行歌名和歌手」，而系统卡没有
             * 第三个位置，所以只能把这两个位重新分配：
             *
             *   title   = 当前歌词句
             *   artist  = 「歌名 - 歌手」（自己拼好，别指望系统拼得对）
             *   album   = 空（填了就会变成三段「歌名 - 歌手 - 专辑」）
             *
             * 没歌词（纯文本歌词 / 还没加载 / 前奏）就原样退回歌名 + 歌手，
             * 布局不跳、也不会把歌名弄丢。
             */
            let (line_no, line) = crate::ios_media::line_now(position);
            /* 有时间轴就按「对调」布局，前奏只是第一行没词而已 */
            let has_lyric = line_no != crate::ios_media::LYRIC_NONE;
            let sub: String;
            let (key1, key2, key3) = if has_lyric {
                sub = if artist.is_empty() {
                    title.to_string()
                } else {
                    format!("{title} - {artist}")
                };
                let top = if line.is_empty() { "♪" } else { line.as_str() };
                (top, sub.as_str(), "")
            } else {
                (title, artist, album)
            };
            if !key1.is_empty() {
                put!("title", ns(key1));
            }
            if !key2.is_empty() {
                put!("artist", ns(key2));
            }
            if !key3.is_empty() {
                put!("albumTitle", ns(key3));
            }
            if duration > 0.0 {
                put!("playbackDuration", num(duration));
            }
            // 已播秒数 + 速率 → 系统自己算进度条位置
            put!(
                "MPNowPlayingInfoPropertyElapsedPlaybackTime",
                num(position.max(0.0))
            );
            // 播放速率：系统靠它判断该显示播放键还是暂停键
            put!(
                "MPNowPlayingInfoPropertyPlaybackRate",
                num(if playing { 1.0 } else { 0.0 })
            );
            /*
             * 「标称速率」也写一份（恒 1.0）。
             * 系统算进度时用的是 rate × 时间差，暂停那一帧 rate=0 就停住；
             * 只写 rate 不写 defaultRate 时，部分系统版本在「暂停 → 恢复」之后
             * 会把卡片上的键停在 ⏸ 不动（2026-11-28 用户第二次报「不同步」）。
             * 两个字段一起给，行为才稳定。
             */
            put!("MPNowPlayingInfoPropertyDefaultPlaybackRate", num(1.0));
            let art = artwork(cover);
            let missing_art = art.is_none();
            /*
             * 真封面拿不到时补一张中立占位图（见 `coverart::placeholder` 的注释）。
             *
             * 不补会怎样：这份字典没 `artwork` 键，`setNowPlayingInfo` 整份覆盖，
             * 卡上原来那张图就没了——用户看到「息屏亮屏后封面消失」。
             * 补上之后卡片至少是完整的一块，真图下好会由 `refetch_cover` 的
             * `reapply` 换回来。
             */
            let art = art.or_else(|| crate::coverart::placeholder().and_then(|p| artwork(&p)));
            if let Some(art) = art {
                put!("artwork", art);
            }

            let Some(np_cls) = cls("MPNowPlayingInfoCenter") else {
                objc_autoreleasePoolPop(pool);
                return;
            };
            let center: Retained<AnyObject> = objc2::msg_send![np_cls, defaultCenter];
            /*
             * 只有「自己那套胶囊」（`shuyin.island.own`）才压系统卡。
             *
             * **2026-11-28 起这条路已经关闭**：设置里删了那颗开关，Swift 侧
             * 启动时把存档改回 false 并收掉历史 activity，`live()` 恒 false。
             * 也就是说系统卡永远挂着——岛上就是 iOS 自带的「正在播放」。
             *
             * 当初为什么会走互斥：留着 nowPlayingInfo，我们的 compact 旁边会挤
             * 一颗 minimal 小黑点（2026-11-27 实测截图），且没有公开 API 只从岛上摘。
             * 但压掉的副作用太大：活动起不来时岛与锁屏一起空。所以彻底不走这条路。
             * LAST 照常记：灵动岛心跳的 last_meta/last_cover 还靠它。
             */
            if crate::island::live() {
                let nil: *mut AnyObject = std::ptr::null_mut();
                let _: () = objc2::msg_send![&center, setNowPlayingInfo: nil];
            } else {
                /*
                 * 代次再核一次，就在真正写卡之前的这几微秒里。
                 *
                 * 从上面建字典到这里，artwork 可能读过一次盘、`cls()` 也可能
                 * 第一次加载类，几百微秒到几毫秒都有可能——而 `apply "遇见"`
                 * 那条正是在这种缝里被 `reapply "告死鸟"` 盖掉的
                 * （2026-12-05，见 `META_SEQ` 的注释）。核不过就直接走人，
                 * 让新歌那一份赢。
                 *
                 * 判据写成「我这一代还算不算最新」而不是只看 `expect_seq`：
                 * 两条显式推送（前端 / 原生接歌）也会互相超车，落后那一份
                 * 同样不该落到卡上，否则卡上是旧歌、`LAST` 里是新歌，
                 * 心跳又得花一秒才纠回来。
                 */
                if META_SEQ.load(O::SeqCst) != my_seq {
                    objc_autoreleasePoolPop(pool);
                    return;
                }
                let _: () = objc2::msg_send![&center, setNowPlayingInfo: &*info];
                PUSHED.store(if playing { 1 } else { 0 }, std::sync::atomic::Ordering::Relaxed);
                /* 记下「这一刻卡被摆到了哪儿」，250ms 对表线程据此按固定节奏补推 */
                if let Ok(mut g) = PUSH_AT.lock() {
                    *g = Some(std::time::Instant::now());
                }
                /*
                 * 显式告诉系统「现在是在播还是暂停」——**只在 macOS 上做**。
                 *
                 * macOS 这颗键确实认 `playbackState`（1=playing 2=paused），
                 * 不给就会「声音在放、卡上还画 ▶」。
                 *
                 * iOS 上这个属性是 macOS-only：真机上要么被系统直接忽略
                 * （日志 `Ignoring setPlaybackState because application does not
                 * contain entitlement com.apple.mediaremote.set-playback-state`），
                 * 要么在「暂停」这一刻**把本 App 从 Now Playing 候选里退掉**
                 * （mediaremoted 的 `CanBeNowPlayingPlayer=false` → 槽位腾空 →
                 * 暂停的卡被收走，正是用户 2026-12-04 报的「暂停一段后播放条
                 * 就没了」）。
                 *
                 * iOS 的键本来就跟**真实音频输出**走：我们暂停时停掉 AudioUnit、
                 * 保留音频会话，系统自己就把卡画成 ▶。这里绝不能再多写一刀。
                 */
                #[cfg(target_os = "macos")]
                {
                    let st: isize = if playing { 1 } else { 2 };
                    let _: () = objc2::msg_send![&center, setPlaybackState: st];
                }

                /*
                 * ♥ 的实心/空心。
                 *
                 * 系统只认 `likeCommand.isActive`，卡片字典里写什么都没有这一格
                 * （`MPNowPlayingInfoPropertyIsLiveStream` 那些是别的东西）。
                 * 这一句缺了就是「收藏成功，心还是空心」——Android 那边是自绘通知，
                 * 换个图标就行，iOS 只能靠这条。
                 */
                /*
                 * 注意：`likeCommand` 是 **MPRemoteCommandCenter** 的方法，不是
                 * MPNowPlayingInfoCenter 的（`center` 上面那个正是后者）。向错的
                 * 类发这个选择器不是编译错——裸 msg_send 在编译期不校验——而是
                 * 运行时 `unrecognized selector` 直接崩。这里回到 `set_like`，
                 * 它自己去拿正确的单例。
                 */
                set_like(fav);
                /* 记进小抄本：原生自己接歌时推卡才有收藏态可填（见 FAV_MEMO） */
                remember_fav(title, artist, fav);
            }

            /* 记下元信息：锁屏按键后要在原地重推状态（见 reapply） */
            if let Ok(mut g) = LAST.lock() {
                /*
                 * **只让新代次覆盖旧代次。**
                 *
                 * 前端 `smtc_update` 与原生接歌（`card_for_parts`）是两条独立
                 * 线程，完全可能交错：A 拿到 seq=7 去建字典，B 拿到 seq=8 先写完
                 * LAST，A 再回来把 LAST 写成 7 —— 而 `META_SEQ` 已经是 8。
                 *
                 * 之后每一次 `reapply` 都带 `Some(7)`，开场那道 `META_SEQ != n`
                 * 校验**次次失败、直接 return**：250ms 对表线程从此再也写不进卡，
                 * 进度条和歌词一起冻在最后一次显式推送的地方，直到用户打开 App
                 * 由前端推一次才恢复（2026-12-05 用户报「锁屏听一会儿歌词就跟不上，
                 * 回 App 又正常」）。
                 *
                 * 判据用 `<=` 而不是 `<`：同一代重复写内容相同，留着无妨，
                 * 还能让「先写卡后记 LAST」的那条老路径自愈。
                 */
                let newer = g.as_ref().map(|x| x.seq <= my_seq).unwrap_or(true);
                if newer {
                    *g = Some(LastInfo {
                        seq: my_seq,
                        title: title.to_string(),
                        artist: artist.to_string(),
                        album: album.to_string(),
                        cover: cover.to_string(),
                        fav,
                    });
                }
            }

            objc_autoreleasePoolPop(pool);

            /*
             * 封面只有网址、本地那份还没落盘时，artwork() 只能放弃（同步路径不能等
             * 网络，见 coverart::lookup）——卡片就没图，灵动岛那颗也是空的
             * （2026-11-28 用户报「灵动岛上没有歌曲封面图片」）。
             *
             * 后台补一次：下好了按最后一次 meta 重推整张卡（reapply → apply，
             * 第二次 lookup 必命中）。同一条网址只试一次，坏链接不会反复起线程。
             */
            if missing_art && cover_missing_on_disk(cover) {
                refetch_cover(cover, playing, position, duration);
            }
        }
    }
}

/// Apple：Now Playing 卡片本身线程安全，不需要绕 run_on_main_thread。
/// （iOS 那个主线程敏感的音频会话配置只在 init 里做一次）
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn update(
    _app: &AppHandle,
    title: String,
    artist: String,
    album: String,
    playing: bool,
    cover: String,
    position: f64,
    duration: f64,
    fav: bool,
) {
    apple::apply(&title, &artist, &album, playing, &cover, position, duration, fav);
}
