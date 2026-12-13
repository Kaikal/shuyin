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

    /* 上一轮若因为异常没走到 completion，这里把它收掉：透明置顶窗留着会吃掉
     * 所有触摸，比面板窄更难查 */
    let stale = HOST_WIN.swap(0, std::sync::atomic::Ordering::SeqCst);
    if stale != 0 {
        let w = stale as *mut AnyObject;
        let _: () = msg_send![w, setHidden: true];
    }

    /*
     * **挑窗口的判据改成「宽度最接近屏宽」。**
     *
     * 前三版都栽在「信任某个标志位」上（`keyWindow`、`isKeyWindow`、`最宽`），
     * 2026-12-13 15:03 那张截图终于把形状看清了：面板宽约屏宽的 38%、贴右边、
     * **底边还溢出屏幕下沿**。这不是「sheet 自己长窄了」，而是 presenter 的 view
     * 根本不在屏幕坐标里（既偏移又变窄），sheet 只能照着那个容器画。
     *
     * 所以比「最宽」更可靠的是 **跟屏宽差多少**：辅助窗口（PiP 画布 1280×160、
     * 输入窗口）可能比屏幕还宽，用「最宽」正好会挑中它们，越改越糟。
     */
    let screen_w = screen_width();
    let mut base: *mut AnyObject = std::ptr::null_mut();
    let mut base_w = 0.0f64;
    let mut win_note = String::new();
    let mut best = f64::MAX;
    let all: *mut AnyObject = msg_send![ui, windows];
    if !all.is_null() {
        let n: usize = msg_send![all, count];
        for i in 0..n.min(10) {
            let w: *mut AnyObject = msg_send![all, objectAtIndex: i];
            if w.is_null() {
                continue;
            }
            let hidden: bool = msg_send![w, isHidden];
            let wvc: *mut AnyObject = msg_send![w, rootViewController];
            let has_vc = !wvc.is_null();
            let is_key: bool = msg_send![w, isKeyWindow];
            let width = window_width(w);
            win_note.push_str(&format!(
                " #{i}:w={width:.0}{}{}{}",
                if is_key { "/key" } else { "" },
                if hidden { "/hidden" } else { "" },
                if has_vc { "" } else { "/novc" }
            ));
            if hidden || !has_vc || width <= 0.0 {
                continue;
            }
            /* 离屏宽越近越可信；keyWindow 打四折（同宽时它优先） */
            let mut score = (width - screen_w).abs();
            if is_key {
                score *= 0.25;
            }
            if score < best {
                best = score;
                base = w;
                base_w = width;
            }
        }
    }
    if base.is_null() {
        base = msg_send![ui, keyWindow];
    }
    if base.is_null() {
        crate::append_log(app, &format!("share: 没有可用窗口{win_note}"));
        return Err("拿不到窗口".into());
    }

    /*
     * **自己开一扇「屏幕大小」的临时窗口来承载面板。**
     *
     * 为什么不再赖在 App 的窗口上：三次截图证明 sheet 的宽度跟 presenter 的
     * view 走，而这台机器上 App 那扇窗口就是一块偏移又变窄的容器——不管按哪个
     * 标志位挑，只要还挂在它下面，面板就还是那条窄卡。
     *
     * 临时窗口的坐标系就是屏幕：iPhone 上 `pageSheet` 宽度贴满、iPad 上
     * `formSheet` 居中，跟 App 自己的布局彻底解耦。用完在 activity 的 completion
     * 里收掉，并把 key window 交还 App——留着一层透明置顶窗口会吃掉所有触摸，
     * 界面会像「点不动」。
     */
    let host: *mut AnyObject = make_host_window(base);
    /* 兜底判据：窗口没建成、没真的显示出来，或者量出来的宽度明显不是屏幕
     * （KVC 读不到 frame 时是 0，读到别的矩形会离谱）→ 一律退回老路。宁可窄，
     * 也不要贴着一块看不见的坐标去 present（那会「点了没反应」）。 */
    let host_w = if host.is_null() { 0.0 } else { window_width(host) };
    let host_ok = if host.is_null() {
        false
    } else {
        let hidden: bool = msg_send![host, isHidden];
        !hidden && (screen_w <= 0.0 || (host_w >= screen_w * 0.9 && host_w <= screen_w * 1.5))
    };
    let use_host = host_ok;
    if !use_host && !host.is_null() {
        let _: () = msg_send![host, setHidden: true];
    }

    /*
     * **不沿 `presentedViewController` 往上爬。**
     *
     * 那条链上可能是 `UIInputWindowController`、PiP 的浮层控制器这类
     * 「借住」在窗口里的控制器，它们的 view 只有一小块；把 sheet present 到
     * 上面就长成截图里那种贴边窄条。直接用窗口的 rootViewController。
     */
    let vc: *mut AnyObject = msg_send![base, rootViewController];
    let presenter: *mut AnyObject = if use_host {
        msg_send![host, rootViewController]
    } else {
        vc
    };
    if presenter.is_null() {
        return Err("拿不到界面控制器".into());
    }
    /*
     * 记录 presenter 上是不是已经挂着别的控制器。
     *
     * UIKit 的规矩：往一个**已经 present 了东西**的控制器上再 present，会
     * 自动转发到最顶层那个。那个顶层可能是个小容器（PiP 浮层 / 输入窗口），
     * sheet 就按它的宽度长成窄条 —— 这正是两次截图的样子。日志里带上这个
     * 标志，下次就能分清「窗口选错」与「被转发到小容器」。
     */
    let pre: *mut AnyObject = msg_send![vc, presentedViewController];
    let pre_flag = if pre.is_null() { 0 } else { 1 };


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
     * iPhone 上**显式定成 pageSheet**，再把 sheet 的宽度跟随关掉。
     *
     * 不写 presentationStyle 时系统用「自动」，会参考 presenter 的 view 尺寸和
     * 当前场景，在某些状态下退成贴边的窄面板（2026-12-13 两次截图）。pageSheet
     * 是 iPhone 上分享面板本来的形态：底部升起、宽度贴满。
     *
     * 光设 style 还不够：iOS 15+ 的 `UISheetPresentationController` 有个
     * `widthFollowsPreferredContentSizeWhenEdgeAttached`，边贴附时宽度会去跟
     * `preferredContentSize` —— `UIActivityViewController` 自己那个 preferred size
     * 并不等于屏宽，于是就成了截图里那条竖着的窄卡。这里显式关掉它，并让 sheet
     * 在紧凑高度下也贴底边（`prefersEdgeAttachedInCompactHeight`），否则会浮成
     * 居中小窗。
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
    let style = if idiom == 1 { 2i64 } else { 1i64 };
    let _: () = msg_send![av, setModalPresentationStyle: style];

    /* `sheetPresentationController` 只在 pageSheet / formSheet 下非空，
     * 老系统（iOS 14 及以前）没有这个方法，返回 nil —— 两种都安全跳过。 */
    let sheet: *mut AnyObject = msg_send![av, sheetPresentationController];
    let has_sheet = !sheet.is_null();
    if has_sheet {
        let _: () = msg_send![
            sheet,
            setWidthFollowsPreferredContentSizeWhenEdgeAttached: false
        ];
        let _: () = msg_send![sheet, setPrefersEdgeAttachedInCompactHeight: true];
        let _: () = msg_send![sheet, setPrefersGrabberVisible: false];
    }

    /* 面板收起后收掉临时窗口、把 key window 交还 App。参数里那两个指针按
     * `usize` 捕获：闭包要 `'static`，裸指针不满足。
     *
     * 两个必须照做的写法（2026-12-13 第 137 次 iOS CI 编译失败踩出来的）：
     *   · 参数**不能写 `bool`**：objc2 只给整数 / 浮点 / 指针实现了 `Encode`，
     *     `bool` 没有 —— 闭包因此不满足 `IntoBlock`（E0277）。BOOL 位写 `i8`。
     *   · 传块写 `&blk`，**不是 `&*blk`**：`StackBlock` 不是指针，解引用必然
     *     E0614。 */
    if use_host {
        let host_addr = host as usize;
        let back_addr = base as usize;
        let blk = block2::StackBlock::new(
            move |_t: *mut AnyObject,
                  _ok: i8,
                  _it: *mut AnyObject,
                  _e: *mut AnyObject| unsafe {
                let w = host_addr as *mut AnyObject;
                if !w.is_null() {
                    let _: () = msg_send![w, setHidden: true];
                }
                let b = back_addr as *mut AnyObject;
                if !b.is_null() {
                    let _: () = msg_send![b, makeKeyWindow];
                }
            },
        );
        let _: () = msg_send![av, setCompletionWithItemsHandler: &blk];
        /* 下一次分享先收掉这一扇（用户连点两次时不会叠两层窗口） */
        HOST_WIN.store(host as usize, std::sync::atomic::Ordering::SeqCst);
    }

    let _: () = msg_send![
        presenter,
        presentViewController: &*av,
        animated: true,
        completion: None::<&AnyObject>
    ];
    /*
     * **面板到底挂上去没有——没挂上就退回老路。**
     *
     * `presentViewController:` 返回时 UIKit 就会把 `presentedViewController` 填上；
     * 为空说明这次被拒了（presenter 的 view 还没进 window 层级、场景切换中……）。
     * 2026-12-13 16:18 用户报「iPhone 分享面板根本出不来了」就是这种：临时窗口
     * 那条路走不通，而旧代码在这里只是把窗口收掉、当作成功返回，前端于是报
     * 「已分享」而屏幕上一动不动。
     *
     * 所以这里不再认命：挂不上就收掉临时窗口、把 key window 还回去，改用 App
     * 自己的窗口再 present 一次——那至少是「窄一点但能弹出来」的老行为。宁可
     * 退到已知可用态，也不让一次点击落空。
     */
    let shown: *mut AnyObject = msg_send![presenter, presentedViewController];
    let mut fb = 0;
    if shown.is_null() {
        if use_host {
            let _: () = msg_send![host, setHidden: true];
            let _: () = msg_send![base, makeKeyWindow];
            HOST_WIN.store(0, std::sync::atomic::Ordering::SeqCst);
            let _: () = msg_send![
                vc,
                presentViewController: &*av,
                animated: true,
                completion: None::<&AnyObject>
            ];
            fb = 1;
        }
    }
    /* 一行日志：`presw` 是 presenter 的实际宽度——sheet 的宽度跟它走，
     * presw≈screen 就说明这次一定铺满；`fb=1` 表示临时窗口这条路被放弃、
     * 退回了 App 窗口（面板会窄，但至少弹得出来）。 */
    let pres_w = {
        let pv: *mut AnyObject = msg_send![presenter, view];
        if pv.is_null() {
            0.0
        } else {
            obj_width(pv, "frame")
        }
    };
    crate::append_log(
        app,
        &format!(
            "share: sheet idiom={idiom} style={style} host={} hostw={host_w:.0} presw={pres_w:.0} basew={base_w:.0} screen={screen_w:.0} sheet={} shown={} fb={fb} pre={pre_flag} win{win_note}",
            if use_host { 1 } else { 0 },
            if has_sheet { 1 } else { 0 },
            if shown.is_null() { 0 } else { 1 }
        ),
    );
    Ok(())
}

/// 给分享面板临时造一扇「屏幕大小」的窗口，返回它（失败返回空指针）。
///
/// 只借坐标空间：根控制器是个空白的 `UIViewController`，背景透明，层级压过
/// App 主窗口（`UIWindowLevelAlert` = 2000）。这样 `pageSheet` 的容器就是屏幕，
/// 不会被 App 自己那块偏移变窄的容器传染。
#[cfg(target_os = "ios")]
unsafe fn make_host_window(base: *mut AnyObject) -> *mut AnyObject {
    use objc2::runtime::AnyClass;
    use objc2::{class, msg_send};

    let Some(win_cls) = AnyClass::get(&CString::new("UIWindow").unwrap_or_default()) else {
        return std::ptr::null_mut();
    };
    let Some(vc_cls) = AnyClass::get(&CString::new("UIViewController").unwrap_or_default()) else {
        return std::ptr::null_mut();
    };
    /* iOS 13+ 必须挂到某个 windowScene 上，否则 makeKeyAndVisible 不会真的显示。
     * scene 从现有窗口借——App 一定有至少一扇窗（上面刚挑过）。 */
    let scene: *mut AnyObject = if base.is_null() {
        std::ptr::null_mut()
    } else {
        msg_send![base, windowScene]
    };
    if scene.is_null() {
        return std::ptr::null_mut();
    }
    let w: *mut AnyObject = msg_send![win_cls, alloc];
    let w: *mut AnyObject = msg_send![w, initWithWindowScene: &*scene];
    if w.is_null() {
        return w;
    }
    let rvc: *mut AnyObject = msg_send![vc_cls, alloc];
    let rvc: *mut AnyObject = msg_send![rvc, init];
    if rvc.is_null() {
        let _: () = msg_send![w, setHidden: true];
        return std::ptr::null_mut();
    }
    /* 透明底：这扇窗只借坐标，别把底下的播放页盖成黑的 */
    let view: *mut AnyObject = msg_send![rvc, view];
    if !view.is_null() {
        let clear: *mut AnyObject = msg_send![class!(UIColor), clearColor];
        if !clear.is_null() {
            let _: () = msg_send![view, setBackgroundColor: &*clear];
        }
    }
    let _: () = msg_send![w, setRootViewController: &*rvc];
    let _: () = msg_send![w, setWindowLevel: 2000.0f64];
    let _: () = msg_send![w, makeKeyAndVisible];
    w
}

/// 上一次分享用的临时窗口（地址）。分享完由 completion 收掉；这里只用来在
/// 下一次分享开头清场，避免连点两次叠出两层透明置顶窗。
#[cfg(target_os = "ios")]
static HOST_WIN: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// 读一扇窗口的宽度。
#[cfg(target_os = "ios")]
unsafe fn window_width(win: *mut AnyObject) -> f64 {
    obj_width(win, "frame")
}

/// 读屏宽（只用于日志对比：窗口宽 != 屏宽 时就是「选错窗口」）。
#[cfg(target_os = "ios")]
unsafe fn screen_width() -> f64 {
    use objc2::{class, msg_send};
    let scr: *mut AnyObject = msg_send![class!(UIScreen), mainScreen];
    if scr.is_null() {
        return 0.0;
    }
    obj_width(scr, "bounds")
}

/// 从任意对象上用 KVC 抠一个矩形属性的宽度。
///
/// `CGRect` 是结构体，项目没引 `objc2-foundation`，结构体返回值没法直接
/// `msg_send` 回来。`valueForKey:@"frame"` 会把它装箱成 `NSValue`，`description`
/// 就是 `{{0, 0}, {393, 852}}` 这种字符串 —— 从里面抠出最后一个尺寸对的宽。
#[cfg(target_os = "ios")]
unsafe fn obj_width(obj: *mut AnyObject, key: &str) -> f64 {
    use objc2::{class, msg_send};
    let key = match CString::new(key) {
        Ok(k) => k,
        Err(_) => return 0.0,
    };
    let key_obj: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: key.as_ptr()];
    if key_obj.is_null() {
        return 0.0;
    }
    let val: *mut AnyObject = msg_send![obj, valueForKey: &*key_obj];
    if val.is_null() {
        return 0.0;
    }
    let desc: *mut AnyObject = msg_send![val, description];
    if desc.is_null() {
        return 0.0;
    }
    let cs: *const std::os::raw::c_char = msg_send![desc, UTF8String];
    if cs.is_null() {
        return 0.0;
    }
    let s = std::ffi::CStr::from_ptr(cs).to_string_lossy().to_string();
    let nums: Vec<f64> = s
        .split(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-'))
        .filter(|t| !t.is_empty() && *t != "-")
        .filter_map(|t| t.parse::<f64>().ok())
        .collect();
    /* {{x, y}, {w, h}} → 倒数第二个数是宽 */
    if nums.len() >= 2 {
        nums[nums.len() - 2]
    } else {
        0.0
    }
}

