//! Windows 任务栏右键菜单。每个任务调用当前可执行文件，由单实例插件转给主进程。
use std::path::Path;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter};
use windows::core::{Interface, Result, HSTRING};
use windows::Win32::Storage::EnhancedStorage::PKEY_Title;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
    StructuredStorage::{PropVariantChangeType, PROPVARIANT, PVCHF_DEFAULT},
};
use windows::Win32::System::Variant::VT_LPWSTR;
use windows::Win32::UI::Shell::{
    Common::{IObjectArray, IObjectCollection}, PropertiesSystem::IPropertyStore,
    DestinationList, EnumerableObjectCollection, ICustomDestinationList, IShellLinkW,
    SetCurrentProcessExplicitAppUserModelID, ShellLink,
};

const TASKS: &[(&str, &str)] = &[
    ("prev", "上一首"),
    ("playpause", "播放 / 暂停"),
    ("next", "下一首"),
    ("lyrics", "显示 / 隐藏桌面歌词"),
];
const FLAG: &str = "--shuyin-task";

fn action(argv: &[String]) -> Option<&'static str> {
    let [_, flag, id] = argv else { return None };
    if flag != FLAG { return None; }
    TASKS.iter().find(|(key, _)| key == id).map(|&(key, _)| key)
}

// 固定到任务栏后，应用未启动也能点任务。等前端恢复队列并订阅后再取走，
// 避免冷启动或很快连点时丢命令。事件仅用于唤醒，重复通知不重复执行。
static PENDING: Mutex<Vec<&'static str>> = Mutex::new(Vec::new());

pub(crate) fn dispatch(app: &AppHandle, argv: &[String]) -> bool {
    let Some(id) = action(argv) else { return false };
    PENDING.lock().unwrap_or_else(|e| e.into_inner()).push(id);
    let _ = app.emit_to("main", "taskbar://pending", ());
    true
}

#[tauri::command]
pub(crate) fn take_taskbar_actions() -> Vec<&'static str> {
    std::mem::take(&mut *PENDING.lock().unwrap_or_else(|e| e.into_inner()))
}

/// 未启动时点「播放 / 暂停」表示要播放。只取队首，不能越过先到的切歌操作。
#[tauri::command]
pub(crate) fn take_taskbar_play() -> bool {
    let mut pending = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    if pending.first() != Some(&"playpause") { return false; }
    pending.remove(0);
    true
}

fn links(exe: &Path) -> Result<IObjectArray> {
    let path = HSTRING::from(exe.as_os_str());
    unsafe {
        let tasks: IObjectCollection = CoCreateInstance(&EnumerableObjectCollection, None, CLSCTX_INPROC_SERVER)?;
        for &(id, title) in TASKS {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
            link.SetPath(&path)?;
            link.SetArguments(&HSTRING::from(format!("{FLAG} {id}")))?;
            link.SetDescription(&HSTRING::from(title))?;
            link.SetIconLocation(&path, 0)?;
            let props: IPropertyStore = link.cast()?;
            let mut value = PROPVARIANT::default();
            PropVariantChangeType(&mut value, &PROPVARIANT::from(title), PVCHF_DEFAULT, VT_LPWSTR)?;
            props.SetValue(&PKEY_Title, &value)?;
            props.Commit()?;
            tasks.AddObject(&link)?;
        }
        tasks.cast()
    }
}

fn register(app_id: &HSTRING, exe: &Path) -> Result<()> {
    unsafe {
        let tasks = links(exe)?;
        let list: ICustomDestinationList = CoCreateInstance(&DestinationList, None, CLSCTX_INPROC_SERVER)?;
        list.SetAppID(app_id)?;
        let mut slots = 0;
        let _removed: IObjectArray = list.BeginList(&mut slots)?;
        let result = list.AddUserTasks(&tasks).and_then(|_| list.CommitList());
        if result.is_err() { let _ = list.AbortList(); }
        result
    }
}

fn with_com<T>(f: impl FnOnce() -> Result<T>) -> Result<T> {
    unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?; }
    let result = f();
    unsafe { CoUninitialize(); }
    result
}

pub(crate) fn setup(app: &AppHandle) {
    // 与安装程序写入快捷方式的标识一致，必须在主窗口创建之前设置。
    let id = HSTRING::from(app.config().identifier.as_str());
    if let Err(e) = unsafe { SetCurrentProcessExplicitAppUserModelID(&id) } {
        super::append_log(app, &format!("taskbar.appid failed: {}", e.code()));
        return;
    }
    // 与分享链接一样，交给 Shell 的路径须去掉 Windows 扩展路径前缀。
    let Ok(exe) = crate::winscheme::self_exe() else { return };
    let app = app.clone();
    std::thread::spawn(move || {
        if let Err(e) = with_com(|| register(&id, &exe)) {
            super::append_log(&app, &format!("taskbar.tasks failed: {}", e.code()));
        }
    });
}

#[cfg(test)]
mod playback_test;

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::System::Com::StructuredStorage::PropVariantToString;

    #[test]
    fn taskbar_only_accepts_explicit_playback_tasks() {
        for args in ["app", "app --deeplink next", "app --shuyin-task quit", "app --shuyin-task next extra"] {
            assert!(action(&args.split_whitespace().map(String::from).collect::<Vec<_>>()).is_none());
        }
    }

    #[test]
    fn taskbar_restore_preserves_command_order() {
        PENDING.lock().unwrap().extend(["playpause", "next", "playpause"]);
        assert!(take_taskbar_play());
        assert!(!take_taskbar_play());
        assert_eq!(take_taskbar_actions(), ["next", "playpause"]);
        assert!(!take_taskbar_play());
    }

    #[test]
    fn taskbar_shell_links_round_trip() {
        with_com(|| unsafe {
            let exe = crate::winscheme::self_exe().unwrap();
            let links = links(&exe)?;
            assert_eq!(links.GetCount()? as usize, TASKS.len());
            for (i, &(key, title)) in TASKS.iter().enumerate() {
                let link: IShellLinkW = links.GetAt(i as u32)?;
                let mut icon = [0; 1024];
                let mut icon_index = -1;
                link.GetIconLocation(&mut icon, &mut icon_index)?;
                assert_eq!(icon_index, 0);
                assert!(String::from_utf16_lossy(&icon).trim_end_matches('\0')
                    .eq_ignore_ascii_case(&exe.to_string_lossy()));
                let mut args = [0; 100];
                link.GetArguments(&mut args)?;
                let args = String::from_utf16_lossy(&args);
                let argv = std::iter::once("app").chain(args.trim_end_matches('\0').split_whitespace())
                    .map(String::from).collect::<Vec<_>>();
                assert_eq!(action(&argv), Some(key));
                let props: IPropertyStore = link.cast()?;
                let mut text = [0; 100];
                PropVariantToString(&props.GetValue(&PKEY_Title)?, &mut text)?;
                assert_eq!(String::from_utf16_lossy(&text).trim_end_matches('\0'), title);
            }
            Ok(())
        }).unwrap();
    }

    #[test]
    #[ignore = "需要 Windows Explorer，使用独立的测试 AppID"]
    fn taskbar_register_isolated_list() {
        with_com(|| unsafe {
            let id = HSTRING::from(format!("cn.shuyin.taskbar-test.{}", std::process::id()));
            register(&id, &std::env::current_exe().unwrap())?;
            let list: ICustomDestinationList = CoCreateInstance(&DestinationList, None, CLSCTX_INPROC_SERVER)?;
            list.DeleteList(&id)
        }).unwrap();
    }
}
