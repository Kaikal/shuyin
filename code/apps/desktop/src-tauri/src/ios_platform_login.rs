//! iOS 平台账号登录的原生桥：**Rust → Swift 开登录页 / Swift → Rust 回凭证**。
//!
//! 桌面走 `platform_login.rs`（WebView2 窗口 + cookies_for_url），安卓走
//! `PlatformLoginActivity`（独立 Activity），两者都不适用于 iOS：
//! Tauri 移动端只有一个 WKWebView，没有多窗口 / cookies_for_url。
//! 所以 iOS 这一层把登录页交给 Swift（`ios/ShuyinPlatformLogin.swift`），
//! 这里只做两件事：
//!   1. `platform_login` 命令在 iOS 分支 dlsym 调 Swift 的 `shuyin_login_open`；
//!   2. 导出 C 入口 `shuyin_login_result` 给 Swift 回调，emit `platform://login`
//!      事件——和桌面 / 安卓**同一个事件名、同一个 payload**，前端一行都不用改。
//!
//! 跨 Rust↔Swift 一律 dlsym（静态 `extern "C"` 会在 Swift .o 还没生成时链接失败）。
//! 全局 AppHandle 用 OnceLock 存：Swift 的 C 回调没有上下文可传，只能从这里取。

use std::ffi::{c_char, c_void, CString};
use std::sync::OnceLock;

use serde_json::json;
use tauri::{AppHandle, Emitter};

/// Swift 侧的 C 回调没有上下文参数，emit 事件要用的 AppHandle 从这里取。
static APP: OnceLock<AppHandle> = OnceLock::new();

extern "C" {
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
}

/// libdl 的 RTLD_DEFAULT：从已加载的全部镜像里找符号（Swift 的 @_cdecl 在主二进制）。
const RTLD_DEFAULT: *mut c_void = -2isize as *mut c_void;

fn lookup(name: &str) -> *mut c_void {
    let Ok(c) = CString::new(name) else {
        return std::ptr::null_mut();
    };
    unsafe { dlsym(RTLD_DEFAULT, c.as_ptr()) }
}

/// 初始化：存 AppHandle + 点亮所有 Swift 的 `@_cdecl` 符号（防 -dead_strip）。
/// 在 `ios_media::init` 旁边、App setup 阶段调用。
pub fn init(app: &AppHandle) {
    let _ = APP.set(app.clone());
    /* 取地址让链接器看见（CI 也校验这些符号都在二进制里），不能只靠 dlsym */
    let _keep = shuyin_login_result as *const ();
    std::hint::black_box(_keep);

    type AdoptFn = unsafe extern "C" fn();
    let p = lookup("shuyin_login_adopt");
    if p.is_null() {
        crate::player::log("login dlsym adopt: symbol NULL");
        return;
    }
    let f: AdoptFn = unsafe { std::mem::transmute(p) };
    unsafe { f() }
}

/// 打开官方登录页（命令立刻返回，结果走 `platform://login` 事件）。
pub fn open(source: &str) -> Result<(), String> {
    type OpenFn = unsafe extern "C" fn(*const c_char);
    let p = lookup("shuyin_login_open");
    if p.is_null() {
        return Err("登录页原生模块没打进包".to_string());
    }
    let c = CString::new(source).map_err(|_| "平台名不合法".to_string())?;
    let f: OpenFn = unsafe { std::mem::transmute(p) };
    unsafe { f(c.as_ptr()) }
    Ok(())
}

/// Swift 登录完成后回调这里，emit 结果给前端。
///
/// payload 与桌面 `platform_login.rs` / 安卓完全一致：
///   · 成功 `{ source, ok: true, cookie }`
///   · 取消 `{ source, ok: false, cancel: true }`
///   · 失败 `{ source, ok: false, error }`
#[no_mangle]
pub extern "C" fn shuyin_login_result(
    source: *const c_char,
    ok: i32,
    cookie: *const c_char,
    cancel: i32,
    error: *const c_char,
) {
    let text = |p: *const c_char| -> String {
        if p.is_null() {
            String::new()
        } else {
            unsafe { std::ffi::CStr::from_ptr(p) }.to_string_lossy().to_string()
        }
    };
    let src = text(source);
    if src.is_empty() {
        return;
    }
    let mut payload = json!({ "source": src, "ok": ok != 0 });
    let ck = text(cookie);
    let er = text(error);
    if ok != 0 {
        payload["cookie"] = json!(ck);
    } else if cancel != 0 {
        payload["cancel"] = json!(true);
    } else if !er.is_empty() {
        payload["error"] = json!(er);
    }
    crate::player::log(&format!(
        "login result ios {src} ok={} len={} cancel={} err={}",
        ok != 0,
        ck.len(),
        cancel != 0,
        er
    ));
    if let Some(app) = APP.get() {
        let _ = app.emit("platform://login", payload);
    }
}
