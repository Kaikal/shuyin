//! iOS 系统分享面板（`UIActivityViewController`）。
//!
//! 为什么必须原生：`navigator.share` 是 **Chrome 浏览器**的 API，WKWebView 里没有
//! 这个对象。安卓早就接上了 `Intent.ACTION_SEND`（见 `Bridge.kt` 的 `share_text`），
//! iOS 这边一直退到「复制文本」——用户在 iPhone 上点分享，只看到一句「已复制」，
//! 微信 / 备忘录 / 信息一个都进不去。
//!
//! 三个必须注意的点：
//!   · **必须回主线程**：Tauri 命令默认跑在 async runtime 线程上，UIKit 不是线程
//!     安全的，在别的线程 `presentViewController:` 会崩。走 `run_on_main_thread`。
//!   · **iPad 不能直接 present**：没配 `popoverPresentationController` 的定位时，
//!     系统会抛 `NSGenericException` 直接闪退。这里在 iPad 上改成 formSheet
//!     （居中卡片），省掉 sourceView/sourceRect 那一套。
//!   · 已经挂着别人的 sheet 时要 present 到**最上面那个**，否则系统静默拒绝，
//!     用户点了没反应——和以前「分享按钮点不了」是同一种体感。
//!
//! 分享内容两种：纯文本（歌名 + 专辑 + 原平台链接 + 落款 + 官网）和一张卡片图。
//! 苹果的 share sheet 按目标 App 自己决定怎么处理：微信收图或文本，备忘录建一条，
//! 信息发短信。

#[cfg(target_os = "ios")]
use std::ffi::CString;

#[cfg(target_os = "ios")]
use objc2::runtime::AnyObject;

/// 拉起系统分享面板。
///
/// `text` 是唯一一条分享内容；`title` / `chooser` 只为对齐安卓那条命令的参数表
/// （安卓拿它们做 `EXTRA_SUBJECT` 和选择器标题），iOS 的 sheet 由系统自己画标题。
///
/// 返回 `Err` 表示面板没起来：前端会退到「复制文本」，不让点击落空。
#[tauri::command]
pub fn share_text(
    app: tauri::AppHandle,
    text: String,
    title: String,
    chooser: String,
) -> Result<(), String> {
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (app, text, title, chooser);
        Err("这个平台没有系统分享面板".into())
    }
    #[cfg(target_os = "ios")]
    {
        let _ = (title, chooser);
        if text.trim().is_empty() {
            return Err("没有可分享的内容".into());
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let app2 = app.clone();
        app.run_on_main_thread(move || {
            let r = unsafe { present(&app2, &text) };
            /* 接收端可能已经超时走人，send 失败无所谓 */
            let _ = tx.send(r);
        })
        .map_err(|e| format!("主线程忙：{e}"))?;
        match rx.recv_timeout(std::time::Duration::from_secs(3)) {
            Ok(r) => r,
            Err(_) => Err("分享面板没有响应".into()),
        }
    }
}

/// 在主线程上把面板弹出来。只在 iOS 编译。
#[cfg(target_os = "ios")]
unsafe fn present(app: &tauri::AppHandle, text: &str) -> Result<(), String> {
    use objc2::{class, msg_send};

    let c = CString::new(text).map_err(|_| "文本里有非法字符".to_string())?;
    let text_obj: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: c.as_ptr()];
    if text_obj.is_null() {
        return Err("文本转换失败".into());
    }
    /* 用 NSMutableArray 逐条 addObject，而不是 arrayWithObjects:count: ——
     * 后者要传对象指针数组，Encode 的类型对不上会编译不过。
     *
     * 参数一律写 `&*ptr`：objc2 只给 `&T` / `&mut T` 实现了 `Encode`，裸
     * `*mut AnyObject` **不能**直接当参数用（接收者可以）。 */
    let items: *mut AnyObject = msg_send![class!(NSMutableArray), array];
    let _: () = msg_send![items, addObject: &*text_obj];
    present_items(app, items)
}

/// 拉起系统分享面板，内容是**一张图**（base64 PNG）。
///
/// 卡片图在 WebView 的 canvas 里画好（`shareCard.ts`），PNG 的 base64 传进来，
/// 这里落一个临时文件再交给 `UIImage` —— 传 `NSData` 给 `initWithData:` 也行，
/// 但文件形式顺带让「存储到文件 / 存到相册」这些活动拿得到内容。
///
/// `text` 是同行的说明文字，作为第二个 activity item：微信收图时会忽略它，
/// 备忘录 / 信息会带上。宁可有、不可少——没有它，收件人只看到一张图不知道出处。
#[tauri::command]
pub fn share_image(
    app: tauri::AppHandle,
    b64: String,
    text: String,
    filename: String,
) -> Result<(), String> {
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (app, b64, text, filename);
        Err("这个平台没有系统分享面板".into())
    }
    #[cfg(target_os = "ios")]
    {
        use std::io::Write;

        let bytes = crate::net::b64_decode(&b64).ok_or_else(|| "图片数据坏了".to_string())?;
        if bytes.len() < 64 {
            return Err("图片数据是空的".into());
        }
        /* 临时目录 + 时间戳：同名覆盖时 UIImage 可能拿到上一次的缓存（iOS 会按
         * 路径缓存图像解码结果），分享出去就是上一首歌的封面。 */
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let name = format!("{stamp}-{filename}");
        let path = std::env::temp_dir().join(&name);
        let mut f = std::fs::File::create(&path).map_err(|e| format!("写临时文件失败：{e}"))?;
        f.write_all(&bytes).map_err(|e| format!("写临时文件失败：{e}"))?;
        drop(f);

        /* 顺手清掉昨天以前留下的分享图：这个目录是系统回收的，但 iOS 上
         * 「临时目录」其实跟着 App 容器走，不主动删会越攒越多。 */
        if let Ok(rd) = std::fs::read_dir(std::env::temp_dir()) {
            let now = stamp;
            for e in rd.flatten() {
                let p = e.path();
                let Some(n) = p.file_name().and_then(|x| x.to_str()) else { continue };
                if !n.ends_with("-shuyin-share.png") && !n.ends_with("-shuyin-share.jpg") {
                    continue;
                }
                /* 文件名前缀那串毫秒时间戳比现在早一天以上才算旧 */
                let old = n
                    .split('-')
                    .next()
                    .and_then(|s| s.parse::<u128>().ok())
                    .map(|t| now.saturating_sub(t) > 24 * 3600 * 1000)
                    .unwrap_or(false);
                if old {
                    let _ = std::fs::remove_file(p);
                }
            }
        }

        let path_str = path.to_string_lossy().to_string();
        let text_owned = text.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        let app2 = app.clone();
        app.run_on_main_thread(move || {
            let r = unsafe { present_image(&app2, &path_str, &text_owned) };
            let _ = tx.send(r);
        })
        .map_err(|e| format!("主线程忙：{e}"))?;
        match rx.recv_timeout(std::time::Duration::from_secs(3)) {
            Ok(r) => r,
            Err(_) => Err("分享面板没有响应".into()),
        }
    }
}

/// 主线程上把「图（+ 文字）」装进 `UIActivityViewController` 并弹出来。
#[cfg(target_os = "ios")]
unsafe fn present_image(app: &tauri::AppHandle, path: &str, text: &str) -> Result<(), String> {
    use objc2::runtime::AnyClass;
    use objc2::{class, msg_send};

    let c = CString::new(path).map_err(|_| "路径里有非法字符".to_string())?;
    let ns_path: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: c.as_ptr()];
    if ns_path.is_null() {
        return Err("路径转换失败".into());
    }
    /* `UIImage` 在 iOS 上是懒加载类的（首次访问前不一定注册），用 `AnyClass::get`
     * 现查，别用 `class!` —— 查不到会直接 panic。 */
    let Some(img_cls) = AnyClass::get(&CString::new("UIImage").unwrap_or_default()) else {
        return Err("UIImage 不存在".into());
    };
    let img: *mut AnyObject = msg_send![img_cls, imageWithContentsOfFile: &*ns_path];
    if img.is_null() {
        return Err("图片读不出来".into());
    }

    let items: *mut AnyObject = msg_send![class!(NSMutableArray), array];
    let _: () = msg_send![items, addObject: &*img];
    /*
     * **不再把 text 当成第二个 activity item。**
     *
     * 2026-12-13 用户报「分享图片和分享文字效果一样，都是一张链接卡片」：
     * 微信收到「图 + 文本」时按文本渲染（文本里有我们的网址，于是变成卡片），
     * 图被丢掉。卡片图上已经有歌名、歌手和官网二维码，文字只会把图挤掉。
     *
     * 参数保留只为对齐前端调用（`bridge.shareImage({ b64, text })`）。
     */
    let _ = text;
    present_items(app, items)
}

/// 拿已经装好的 activity items 去弹面板（文本 / 图片两条路共用）。
#[cfg(target_os = "ios")]
unsafe fn present_items(app: &tauri::AppHandle, items: *mut AnyObject) -> Result<(), String> {
    use objc2::runtime::AnyClass;
    use objc2::{class, msg_send};

    let ui: *mut AnyObject = msg_send![class!(UIApplication), sharedApplication];
    if ui.is_null() {
        return Err("UIApplication 拿不到".into());
    }

    /*
     * **取窗口的顺序要重排。**
     *
     * 以前是 `keyWindow` → nil 就 `windows.firstObject`。2026-12-13 用户截图里
     * 面板「收在右边、显示不全」——那是 present 到了一个**不是主窗口**的窗口上
     * （多 scene / PiP 之后 `windows` 的顺序并不保证主窗口在最前）。
     *
     * 现在：先 keyWindow；再遍历找 `isKeyWindow` 的那扇；都没有就用
     * `windows.firstObject` 兜底。
     */
    let mut win: *mut AnyObject = msg_send![ui, keyWindow];
    if win.is_null() {
        let all: *mut AnyObject = msg_send![ui, windows];
        if !all.is_null() {
            let n: usize = msg_send![all, count];
            for i in 0..n {
                let w: *mut AnyObject = msg_send![all, objectAtIndex: i];
                if w.is_null() {
                    continue;
                }
                let is_key: bool = msg_send![w, isKeyWindow];
                if is_key {
                    win = w;
                    break;
                }
            }
            if win.is_null() && n > 0 {
                win = msg_send![all, objectAtIndex: 0];
            }
        }
    }
    if win.is_null() {
        return Err("拿不到窗口".into());
    }

    /*
     * **不沿 `presentedViewController` 往上爬。**
     *
     * 那条链上可能是 `UIInputWindowController`、PiP 的浮层控制器这类
     * 「借住」在窗口里的控制器，它们的 view 只有一小块；把 sheet present 到
     * 上面就长成截图里那种贴边窄条。直接用窗口的 rootViewController。
     */
    let vc: *mut AnyObject = msg_send![win, rootViewController];
    if vc.is_null() {
        return Err("拿不到界面控制器".into());
    }


    let Some(av_cls) =
        AnyClass::get(&CString::new("UIActivityViewController").unwrap_or_default())
    else {
        return Err("UIActivityViewController 不存在".into());
    };
    let av: *mut AnyObject = msg_send![av_cls, alloc];
    let av: *mut AnyObject = msg_send![
        av,
        initWithActivityItems: &*items,
        applicationActivities: None::<&AnyObject>
    ];
    if av.is_null() {
        return Err("分享面板建不起来".into());
    }

    /*
     * iPhone 上**显式定成 pageSheet**。
     *
     * 不写这一句时系统用的是「自动」——它会参考 presenter 的 view 尺寸和当前
     * 场景，在某些状态下退成贴边的窄面板（2026-12-13 截图）。pageSheet 是
     * iPhone 上分享面板本来的形态：底部升起、宽度贴满。
     *
     * iPad（idiom == 1）维持 formSheet（居中卡片）：那边真正的正道是 popover +
     * sourceRect，但算锚点要传 CGRect 给 `popoverPresentationController`，
     * formSheet 更省事且不会崩。
     */
    let dev: *mut AnyObject = msg_send![class!(UIDevice), currentDevice];
    let idiom: i64 = if dev.is_null() {
        0
    } else {
        msg_send![dev, userInterfaceIdiom]
    };
    if idiom == 1 {
        /* UIModalPresentationFormSheet = 2 */
        let _: () = msg_send![av, setModalPresentationStyle: 2i64];
    } else {
        /* UIModalPresentationPageSheet = 1 */
        let _: () = msg_send![av, setModalPresentationStyle: 1i64];
    }

    let _: () = msg_send![
        vc,
        presentViewController: &*av,
        animated: true,
        completion: None::<&AnyObject>
    ];
    /* 一行日志：下次再出现「面板贴边」能直接看出是落在哪种形态上 */
    crate::append_log(
        app,
        &format!(
            "share: sheet idiom={idiom} style={}",
            if idiom == 1 { 2 } else { 1 }
        ),
    );
    Ok(())
}

