//! Windows 端分享链接协议注册（`shuyin://song?…`）。
//!
//! 背景（2026-12-26 用户反馈「分享链接点不开应用」）：
//! App 端三端都已实现接收 `shuyin://song?…` 深链（见 `lib.rs` 的
//! `stage_deeplink`、`on_run_event`），官网落地页也补了跳转。但 Windows
//! 端之前**根本没注册这个协议**——`on_run_event` 里的 `RunEvent::Opened`
//! 只对 macOS / iOS 生效（`#[cfg(any(target_os = "macos", target_os = "ios"))]`），
//! Windows 从不处理，`tauri.conf.json` 的 `windows: []` 也是空的。
//!
//! 结果：浏览器里点 `shuyin://song?…`，系统找不到能处理这个协议的应用，
//! 直接提示「无法打开」。所以必须把协议注册进来，系统才会把 URL 路由给本进程。
//!
//! 注册方式：写 **HKCU**（当前用户）注册表——
//!   · HKCU\Software\Classes\shuyin\shell\open\command = "exe路径" --deeplink "%1"
//! 用户级写入无需管理员权限，装完即生效；写不进去（权限/锁定）只记日志，
//! 不影响应用本身运行——最坏情况是链接打不开，但应用照常可用。
//!
//! `%1` 是系统把整条 `shuyin://song?p=…&t=…` 原样传给进程的占位符，
//! 命令行收到后交给 `stage_deeplink` 落盘，前端取走搜索播放。

use std::fs;
use std::path::PathBuf;
use std::process;

/// 协议名，与前端 `deeplink.ts` / 落地页跳转一致。
pub const SCHEME: &str = "shuyin";

/// 注册 `shuyin://` 协议。启动时调用一次。
///
/// 返回 `Ok(())` 表示注册成功（或已经注册过）；`Err(String)` 表示写注册表失败，
/// 调用方记日志即可，不阻塞应用启动。
pub fn register() -> Result<(), String> {
    let exe = self_exe()?;
    /* 把 exe 路径转成 `"C:\…\shuyin.exe"` 形式（含引号，路径可能有空格） */
    let exe_str = format!("\"{}\"", exe.display());
    let cmd = format!("{exe_str} --deeplink \"%1\"");

    winreg::Registry::current_user()
        .create_key(format!("Software\\Classes\\{SCHEME}"))
        .and_then(|k| {
            /* 显示名：点开链接时系统可能用它做文案 */
            k.set_value("", &format!("疏音分享链接"))?;
            k.set_value("URL Protocol", &"")?;
            Ok(())
        })
        .and_then(|_| {
            let k = winreg::Registry::current_user()
                .create_key(format!("Software\\Classes\\{SCHEME}\\shell\\open\\command"))?;
            k.set_value("", &cmd)?;
            Ok(())
        })
        .map_err(|e| format!("注册 {SCHEME}:// 协议失败: {e}"))?;

    Ok(())
}

/// 取当前进程 exe 的绝对路径。
fn self_exe() -> Result<PathBuf, String> {
    match fs::canonicalize(process::current_exe().as_ref()) {
        Ok(p) => Ok(p),
        Err(e) => Err(format!("取进程 exe 路径失败: {e}")),
    }
}
