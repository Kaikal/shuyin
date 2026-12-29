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

use std::env;
use std::path::PathBuf;

use winreg::enums::HKEY_CURRENT_USER;
use winreg::RegKey;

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

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);

    /* 协议根键：显示名 + URL Protocol 标记（后者告诉系统这是个可调起的协议） */
    let (key, _disp) = hkcu
        .create_subkey(format!("Software\\Classes\\{SCHEME}"))
        .map_err(|e| format!("创建 {SCHEME} 协议键失败: {e}"))?;
    key.set_value("", &"疏音分享链接")
        .map_err(|e| format!("写协议显示名失败: {e}"))?;
    key.set_value("URL Protocol", &"")
        .map_err(|e| format!("写 URL Protocol 失败: {e}"))?;

    /* 打开命令：系统把整条 URL 作为 %1 传给本进程 */
    let (cmd_key, _disp2) = hkcu
        .create_subkey(format!("Software\\Classes\\{SCHEME}\\shell\\open\\command"))
        .map_err(|e| format!("创建 open command 键失败: {e}"))?;
    cmd_key
        .set_value("", &cmd)
        .map_err(|e| format!("写 open command 失败: {e}"))?;

    Ok(())
}

/// 取当前进程 exe 的绝对路径。
///
/// **不能直接用 `fs::canonicalize` 的结果**：Windows 上它返回的是
/// `\\?\D:\...\shuyin.exe` 这种 verbatim 前缀路径，写进注册表后系统
/// （ShellExecute）解析 `"\\?\..."` 会失败，点链接根本没反应
/// （2026-12-27 实查：注册表里正是 `"\\?\D:\Shuyin\shuyin-desktop.exe" --deeplink "%1"`）。
/// `env::current_exe()` 本身已经是绝对路径，只需要把可能带上的 `\\?\`
/// 前缀剥掉（`\\?\UNC\server\share` 还原成 `\\server\share`）。
pub(crate) fn self_exe() -> Result<PathBuf, String> {
    let exe = env::current_exe().map_err(|e| format!("取进程 exe 路径失败: {e}"))?;
    Ok(strip_verbatim(exe))
}

/// 去掉 Windows 扩展长度路径前缀，还原成普通可执行路径。
fn strip_verbatim(p: PathBuf) -> PathBuf {
    /* 先转成独立 String：`to_string_lossy()` 的 Cow 会借着 `p`，else 分支就移不走 p 了 */
    let s = p.to_string_lossy().into_owned();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        p
    }
}
