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
//!
//! ## 2026-12-13 「面板贴边 + 整屏卡死」的最终结论
//!
//! 前四版（挑 keyWindow / 挑 isKeyWindow / 挑最宽 / 自己开一扇屏幕大小的临时窗口）
//! 全部无效，而 15:03 那张截图终于把形状说清了：面板**按一块比屏幕更大的画布居中**
//! 摆放 —— 于是它露在右侧、底边溢出屏幕，连「取消」都被切到屏幕外，用户点不到、
//! 收不掉，整个界面被一层收不掉的模态挡住，看起来就是「卡死」。
//!
//! 所以这次不猜标志位，改做四件可验证的事：
//!   1. **量**：把 App 窗口、控制器视图、屏幕的 frame 全部记进日志（`share: geom ...`）
//!   2. **专窗**：面板呈现在我们自建的 `UIWindow` 里（显式绑主窗口的 scene、
//!      frame=屏幕 bounds、根视图透明）。主窗口挂载歪（tao 的 dance 只对
//!      启动前创建的窗口执行，我们的窗口启动后才建，从未享受过）就修不了——
//!      运行期 `setScreen` 分享后进后台必崩（batch13/14），启动时刻做整个
//!      App 黑屏（batch16）——都不碰主窗口，给面板开新窗
//!   3. **锚**：popover 形态 + 自造锚点视图（与专窗根视图重合），sourceRect 指向它；
//!      面板大小另由 `preferredContentSize` 定死为整屏
//!   4. **量**：1.4 秒后回主线程复核一次面板几何，**只记日志**——batch15 实测
//!      越界自动 dismiss 会把还能用的面板自己关掉（「过几秒自己消失」），已撤；
//!      present 被系统静默拒绝时，这条负责把专窗收掉、还原主窗
//!
//! 另外，**present 调用被接受就返回 Ok**：present 是异步转场，当场读
//! `presentedViewController` 读到 nil 不代表失败（2026-12-13 19:03 截图实锤，
//! 面板已弹出前端却收到 Err，连带一次点击弹出两条提示）。失败判定交给日志。

#[cfg(target_os = "ios")]
use std::ffi::CString;

#[cfg(target_os = "ios")]
use objc2::runtime::AnyObject;

/// `CGSize` 的裸结构：给 `setPreferredContentSize:` 按值传参用（objc2 要求
/// 参数实现 `Encode`，照 UIKit 头文件的 `{CGSize=dd}` 写）。
#[cfg(target_os = "ios")]
#[repr(C)]
struct CGSizeRaw {
    w: f64,
    h: f64,
}

#[cfg(target_os = "ios")]
unsafe impl objc2::Encode for CGSizeRaw {
    const ENCODING: objc2::Encoding = objc2::Encoding::Struct(
        "CGSize",
        &[
            <f64 as objc2::Encode>::ENCODING,
            <f64 as objc2::Encode>::ENCODING,
        ],
    );
}

/// `CGRect` 的裸结构：给 `drawViewHierarchyInRect:` 按值传参用（同 `CGSizeRaw`）。
#[cfg(target_os = "ios")]
#[repr(C)]
#[derive(Clone, Copy)]
struct CGRectRaw {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

#[cfg(target_os = "ios")]
unsafe impl objc2::Encode for CGRectRaw {
    const ENCODING: objc2::Encoding = objc2::Encoding::Struct(
        "CGRect",
        &[
            <f64 as objc2::Encode>::ENCODING,
            <f64 as objc2::Encode>::ENCODING,
            <f64 as objc2::Encode>::ENCODING,
            <f64 as objc2::Encode>::ENCODING,
        ],
    );
}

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
        /* 主线程忙起来（解码大图 / 场景切换）时 3 秒根本不够，超时的话前端
         * 会报「生成失败」，而面板随后才弹出来 —— 用户看到的就是两个矛盾的
         * 提示。放宽到 10 秒：present 本身是异步的，等的就是主线程腾出手。 */
        match rx.recv_timeout(std::time::Duration::from_secs(10)) {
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
        f.write_all(&bytes)
            .map_err(|e| format!("写临时文件失败：{e}"))?;
        drop(f);

        /* 顺手清掉昨天以前留下的分享图：这个目录是系统回收的，但 iOS 上
         * 「临时目录」其实跟着 App 容器走，不主动删会越攒越多。 */
        if let Ok(rd) = std::fs::read_dir(std::env::temp_dir()) {
            let now = stamp;
            for e in rd.flatten() {
                let p = e.path();
                let Some(n) = p.file_name().and_then(|x| x.to_str()) else {
                    continue;
                };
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
        /* 主线程忙起来（解码大图 / 场景切换）时 3 秒根本不够，超时的话前端
         * 会报「生成失败」，而面板随后才弹出来 —— 用户看到的就是两个矛盾的
         * 提示。放宽到 10 秒：present 本身是异步的，等的就是主线程腾出手。 */
        match rx.recv_timeout(std::time::Duration::from_secs(10)) {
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

    /* 屏幕的 frame：量画布用。`{{0, 0}, {w, h}}` → 后两个数是宽高。 */
    let scr: *mut AnyObject = msg_send![class!(UIScreen), mainScreen];
    let screen_desc = if scr.is_null() {
        String::new()
    } else {
        obj_desc(scr, "bounds")
    };
    let sn = nums_of(&screen_desc);
    let (screen_w, screen_h) = if sn.len() >= 2 {
        (sn[sn.len() - 2], sn[sn.len() - 1])
    } else {
        (0.0, 0.0)
    };

    /*
     * **挑窗口的判据是「宽度最接近屏宽」。**
     *
     * `keyWindow` / `isKeyWindow` / `最宽` 三个标志位都试过了：辅助窗口（PiP 画布
     * 1280×160、输入窗口）会互相插队，用「最宽」正好挑中它们。真正稳定的判据是
     * **跟屏宽差多少**，keyWindow 同宽时优先。
     */
    let mut base: *mut AnyObject = std::ptr::null_mut();
    let mut base_desc = String::new();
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
            let frame_desc = obj_desc(w, "frame");
            let width = obj_width(w, "frame");
            win_note.push_str(&format!(
                " #{i}:{frame_desc}{}{}{}",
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
                base_desc = obj_desc(w, "frame");
            }
        }
    }
    if base.is_null() {
        base = msg_send![ui, keyWindow];
        if !base.is_null() {
            base_desc = obj_desc(base, "frame");
        }
    }
    if base.is_null() {
        crate::append_log(app, &format!("share: 没有可用窗口{win_note}"));
        return Err("拿不到窗口".into());
    }

    /*
     * **主窗口永远不碰。**
     *
     * batch13/14 在这里跑过 tao screen dance 的第一步（`setScreen` 摘掉再挂回），
     * 真机实测：只要碰过这一下，App 分享后进后台 1~5 秒内必死重启（日志 `app.start`
     * 紧跟 `entered background`），用户看到的就是黑屏；batch16 把同一套 dance 挪到
     * 启动时刻做，整个 App 直接黑屏打不开。结论：已挂场景的活窗口碰不得，面板
     * 呈现改走我们自建的专窗（见 `ensure_share_window`），主窗口本身零接触。
     */

    /*
     * **把画布拉回屏幕。**
     *
     * 15:03 截图里面板「贴右 + 底边溢出」只有一个解释：系统按 presenter 的画布
     * 居中摆放，而这块画布比屏幕大。窗口宽高一旦偏离屏幕超过 8%，这里直接用 KVC
     * 把 `frame` 摆成 `UIScreen.bounds`（`NSValue` 装箱 CGRect，KVC 能直接拆箱，
     * 省掉自己声明 `CGRect` 结构体 + 实现 `Encode` 那套）。
     *
     * 只在明显偏离时动手：窗口本来就对的话这条分支是空操作，不会让正常的布局抖一下。
     */
    let mut fixed = 0;
    let bf = nums_of(&base_desc);
    if bf.len() >= 4 && screen_w > 0.0 && screen_h > 0.0 {
        let (bw, bh) = (bf[2], bf[3]);
        let off = (bw - screen_w).abs() > screen_w * 0.08 || (bh - screen_h).abs() > screen_h * 0.08;
        if off {
            let kf = CString::new("frame").unwrap_or_default();
            let kb = CString::new("bounds").unwrap_or_default();
            let key_f: *mut AnyObject =
                msg_send![class!(NSString), stringWithUTF8String: kf.as_ptr()];
            let key_b: *mut AnyObject =
                msg_send![class!(NSString), stringWithUTF8String: kb.as_ptr()];
            if !key_f.is_null() && !key_b.is_null() && !scr.is_null() {
                let boxed: *mut AnyObject = msg_send![scr, valueForKey: &*key_b];
                if !boxed.is_null() {
                    let _: () = msg_send![base, setValue: &*boxed forKey: &*key_f];
                    let _: () = msg_send![base, layoutIfNeeded];
                    fixed = 1;
                }
            }
            base_desc = obj_desc(base, "frame");
        }
    }

    /*
     * **分享专窗（面板的新家）。**
     *
     * 专窗场景绑定正确、frame 就是屏幕 bounds——面板在里面摆位不再依赖主窗口
     * 的挂载。造不出专窗（主窗口没绑 scene 的旧生命周期）就退回主窗口呈现。
     * 主窗口本身永远不被碰：不 setScreen、不重挂 rootVC、不 makeKey。
     */
    let pw = ensure_share_window(base, scr);
    let pw_flag = if pw.is_null() { 0 } else { 1 };

    let (vc, vc_view) = if pw.is_null() {
        /*
         * **直接用窗口的 rootViewController，不沿 `presentedViewController` 往上爬。**
         *
         * 那条链上可能是 `UIInputWindowController`、PiP 浮层控制器这类「借住」的
         * 控制器，它们的 view 只有一小块；present 到上面就长成贴边窄条。
         */
        let vc0: *mut AnyObject = msg_send![base, rootViewController];
        if vc0.is_null() {
            return Err("拿不到界面控制器".into());
        }
        let v0: *mut AnyObject = msg_send![vc0, view];
        (vc0, v0)
    } else {
        let vc0: *mut AnyObject = msg_send![pw, rootViewController];
        let v0: *mut AnyObject = msg_send![vc0, view];
        (vc0, v0)
    };
    let vc_desc = if vc_view.is_null() {
        String::new()
    } else {
        obj_desc(vc_view, "frame")
    };
    /*
     * **给专窗垫一张主窗口快照。**
     *
     * 专窗成为 key 窗口后，主窗口的 WebView 内容并不从透明专窗底下透出来
     * （真机看到的是黑的一片）。把主窗口画面截一张图垫在专窗最底层——先于
     * 锚点视图创建，锚点与面板自然落在它上面。只读渲染，不碰主窗口层级。
     */
    if !pw.is_null() {
        let old_snap = SHARE_SNAP.load(std::sync::atomic::Ordering::SeqCst) as *mut AnyObject;
        if !old_snap.is_null() {
            let _: () = msg_send![old_snap, removeFromSuperview];
            SHARE_SNAP.store(0, std::sync::atomic::Ordering::SeqCst);
        }
        let snap = snapshot_main_view(base);
        if !snap.is_null() {
            let pw_vc: *mut AnyObject = msg_send![pw, rootViewController];
            if !pw_vc.is_null() {
                let pwv: *mut AnyObject = msg_send![pw_vc, view];
                if !pwv.is_null() {
                    let _: () = msg_send![pwv, addSubview: &*snap];
                    SHARE_SNAP.store(snap as usize, std::sync::atomic::Ordering::SeqCst);
                }
            }
        }
    }
    /* 专窗亮相：必须先可见、成 key，present 才会被接受 */
    if !pw.is_null() {
        let _: () = msg_send![pw, setHidden: false];
        let _: () = msg_send![pw, makeKeyAndVisible];
    }
    /* presenter 上是不是已经挂着别的控制器：UIKit 会自动转发到最顶层那个，
     * 那可能是个小容器。日志带上这个标志，下次能分清「窗口不对」与「被转发」。 */
    let pre: *mut AnyObject = msg_send![vc, presentedViewController];
    let pre_flag = if pre.is_null() { 0 } else { 1 };

    /*
     * **造 / 复用锚点控制器**：一块与根视图完全重合、我们自己掌控 frame 的透明视图。
     * 为什么必须有它，见 `ensure_anchor_vc` 的注释——系统的浮起面板按「来源锚点」
     * 摆位置，锚点落在哪块画布上我们不能赌，就自己给一块确定对的。
     */
    let anchor_vc = ensure_anchor_vc(vc, vc_view);
    if anchor_vc.is_null() {
        return Err("锚点控制器建不起来".into());
    }
    let anchor_view: *mut AnyObject = msg_send![anchor_vc, view];
    if anchor_view.is_null() {
        return Err("锚点视图建不起来".into());
    }
    let anchor_desc = obj_desc(anchor_view, "frame");

    let Some(av_cls) = AnyClass::get(&CString::new("UIActivityViewController").unwrap_or_default())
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
     * **形态定为 popover，锚点指到锚点视图。**
     *
     * 这代系统的浮起分享卡片就是 popover 形态（Liquid Glass 浮层）；「自动」形态
     * 下系统自己挑的来源不在屏幕坐标里——两批截图都是「贴右 + 底边溢出」，
     * 正是一张卡片以屏幕外某点为中心摆放的样子。显式 popover + sourceView/
     * sourceRect = 锚点视图的 bounds：锚点与 App 界面完全重合，卡片只能以
     * App 所在的屏幕为中心摆放，没有别的摆法。
     *
     * iPad 同样适用——popover 在那边是一等公民；之前的 formSheet 只是绕开
     * 「popover 没锚点会抛 NSGenericException」的省事写法，现在锚点有了。
     * （UIModalPresentationPopover = 7）
     */
    let _: () = msg_send![av, setModalPresentationStyle: 7i64];

    /*
     * **把面板宽度定死为整屏。**
     *
     * popover 的宽高由被呈现控制器的 `preferredContentSize` 决定（不设就是系统
     * 默认 ~320pt 窄卡，锚点再大也只决定落点、不决定大小）——这就是「缩在一边」
     * 的真正原因，跟窗口挂载无关。摆成屏幕大小：iPhone 上若系统把 popover 适配
     * 成全宽 sheet（默认行为）这条不生效，若真以 popover 形态浮起，它就是
     * 一块与 App 界面重合的浮层。位置交给 sourceRect（锚点 = 整个界面），
     * 大小交给 preferredContentSize，两头都固定，不再有歧义。
     */
    if screen_w > 0.0 && screen_h > 0.0 {
        let _: () = msg_send![
            av,
            setPreferredContentSize: CGSizeRaw { w: screen_w, h: screen_h }
        ];
    }

    let pop: *mut AnyObject = msg_send![av, popoverPresentationController];
    let mut pop_flag = 0;
    if !pop.is_null() {
        let _: () = msg_send![pop, setSourceView: &*anchor_view];
        if let (Ok(kb), Ok(ksr)) = (CString::new("bounds"), CString::new("sourceRect")) {
            let key_b: *mut AnyObject =
                msg_send![class!(NSString), stringWithUTF8String: kb.as_ptr()];
            let key_sr: *mut AnyObject =
                msg_send![class!(NSString), stringWithUTF8String: ksr.as_ptr()];
            let boxed: *mut AnyObject = msg_send![anchor_view, valueForKey: &*key_b];
            if !boxed.is_null() && !key_sr.is_null() {
                let _: () = msg_send![pop, setValue: &*boxed forKey: &*key_sr];
            }
        }
        pop_flag = 1;
    }

    /* 专窗路径：记下主窗口地址，present 被拒时 verify 里还原用 */
    if !pw.is_null() {
        SHARE_BASE.store(base as usize, std::sync::atomic::Ordering::SeqCst);
    }

    /*
     * **面板收起的统一出口：completionWithItemsHandler。**
     *
     * 这是 UIActivityViewController 被收掉时系统必调的块——选完目标 App、点
     * 取消、点面板外都算（completed=false 区分）。在这里藏专窗、还原主窗口
     * 为 key。**绝不能用 present 的 completion 干这件事**：那个块是「呈现
     * 动画播完」时调的，batch17 在那里藏专窗，等于面板刚弹出半秒就被自己
     * 掀了——用户看到的「面板自己关掉」（2026-12-13 22:10 日志实锤：present
     * 后约 1 秒 completion 即到，面板 384×500 卡片明明已经摆好）。
     * 闭包里只搬 usize 地址和 AppHandle 克隆（都要 Send）。
     */
    let pw_addr = pw as usize;
    let base_addr = base as usize;
    let app_cb = app.clone();
    let blk = block2::StackBlock::new(
        move |_act: *mut AnyObject, _done: i8, _items: *mut AnyObject, _err: *mut AnyObject| {
            if pw_addr != 0 {
                unsafe {
                    let pw2 = pw_addr as *mut AnyObject;
                    let base2 = base_addr as *mut AnyObject;
                    let _: () = msg_send![pw2, setHidden: true];
                    if !base2.is_null() {
                        let _: () = msg_send![base2, makeKeyAndVisible];
                    }
                }
                crate::append_log(&app_cb, "share: 面板收起，专窗已藏、主窗已还原");
            }
        },
    );
    let _: () = msg_send![av, setCompletionWithItemsHandler: &blk];

    let _: () = msg_send![
        anchor_vc,
        presentViewController: &*av,
        animated: true,
        completion: None::<&AnyObject>
    ];
    /*
     * **面板到底挂上去没有**——只记日志，不当失败判据。
     *
     * `presentViewController:` 是异步转场，present 刚返回时读
     * `presentedViewController` 可能还没填上；把它当成失败会让前端弹错误提示、
     * 又退回复制再弹一条「已复制」，用户一次点击看到两条通知（2026-12-13
     * 19:03 截图实锤：面板明明已经弹出，前端却收到了 Err）。真正的失败
     * （面板一直不出现）由 `verify_sheet` 的日志兜底记录，前端不参与判定。
     */
    let shown: *mut AnyObject = msg_send![anchor_vc, presentedViewController];
    let shown_flag = if shown.is_null() { 0 } else { 1 };

    crate::append_log(
        app,
        &format!(
            "share: geom style=7 pop={pop_flag} pw={pw_flag} screen={screen_desc} base={base_desc} vc={vc_desc} anchor={anchor_desc} shown={shown_flag} fixed={fixed} pre={pre_flag} win{win_note}"
        ),
    );

    /*
     * **1.4 秒后回主线程复核一次几何——只记日志。**
     *
     * 面板的布局在下一次 runloop 才定下来，present 当刻读到的 frame 还没意义。
     * 复核把面板视图的真实 frame 记进日志，供贴边排查用。曾经在这里对越界
     * 面板自动 dismiss：batch15 实测贴右的面板必中 `x > 屏宽20%` 被自己关掉，
     * 用户看到「面板弹出来过几秒自己消失」——保底变成了帮凶，已撤。
     */
    {
        let app2 = app.clone();
        let av_addr = av as usize;
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(1400));
            let app3 = app2.clone();
            let _ = app2.run_on_main_thread(move || unsafe {
                verify_sheet(&app3, av_addr as *mut AnyObject);
            });
        });
    }

    Ok(())
}

/// 「锚点」控制器：一块与根视图完全重合、frame 由我们逐次摆正的透明视图。
///
/// 为什么必须有它——tao 的源码自己承认：iOS 窗口在应用初始化完成之前创建时，
/// 会出现 **"offcenter and sized incorrectly"**（偏心、尺寸不对），tao 为此在
/// `app_state.rs` 里写了一段「screen dance」修复。网页层（wry）继承的是内容视图
/// 的 frame，视口 402×874 说明 App 界面本身是对的；但系统浮起面板按「来源锚点」
/// 摆位置，锚点落在哪块画布上我们不能赌——两批截图（贴右 + 底边溢出）按算术
/// 反推，正是一张卡片在约两倍屏宽的画布里居中后露出来的部分。
///
/// 所以锚点自己造：frame 逐次摆成根视图的 bounds——根视图和 App 界面完全重合，
/// 与它重合的锚点必然就在屏幕坐标里。`userInteractionEnabled = NO`：锚点不挡
/// 网页的任何触摸；分享面板自己的视图由 UIKit 加在窗口最上层，也不受影响。
#[cfg(target_os = "ios")]
static ANCHOR_VC: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// 取（必要时新建）锚点控制器；父控制器不是当前 root 时重建。
#[cfg(target_os = "ios")]
unsafe fn ensure_anchor_vc(root_vc: *mut AnyObject, root_view: *mut AnyObject) -> *mut AnyObject {
    use objc2::runtime::AnyClass;
    use objc2::{class, msg_send};

    if root_vc.is_null() || root_view.is_null() {
        return std::ptr::null_mut();
    }
    let mut child = ANCHOR_VC.load(std::sync::atomic::Ordering::SeqCst) as *mut AnyObject;
    /* 复用上一块锚点，但它的父控制器必须还是现在这个 root（窗口重建过就重造） */
    if !child.is_null() {
        let parent: *mut AnyObject = msg_send![child, parentViewController];
        if parent.is_null() || parent as usize != root_vc as usize {
            let v: *mut AnyObject = msg_send![child, view];
            if !v.is_null() {
                let _: () = msg_send![v, removeFromSuperview];
            }
            let _: () = msg_send![child, removeFromParentViewController];
            child = std::ptr::null_mut();
            ANCHOR_VC.store(0, std::sync::atomic::Ordering::SeqCst);
        }
    }
    if child.is_null() {
        let Some(vc_cls) =
            AnyClass::get(&CString::new("UIViewController").unwrap_or_default())
        else {
            return std::ptr::null_mut();
        };
        let c: *mut AnyObject = msg_send![vc_cls, alloc];
        let c: *mut AnyObject = msg_send![c, init];
        if c.is_null() {
            return std::ptr::null_mut();
        }
        let v: *mut AnyObject = msg_send![c, view];
        if v.is_null() {
            return std::ptr::null_mut();
        }
        let _: () = msg_send![v, setUserInteractionEnabled: false];
        let clear: *mut AnyObject = msg_send![class!(UIColor), clearColor];
        if !clear.is_null() {
            let _: () = msg_send![v, setBackgroundColor: &*clear];
        }
        let _: () = msg_send![root_vc, addChildViewController: &*c];
        let _: () = msg_send![root_view, addSubview: &*v];
        let _: () = msg_send![c, didMoveToParentViewController: &*root_vc];
        ANCHOR_VC.store(c as usize, std::sync::atomic::Ordering::SeqCst);
        child = c;
    }
    /* frame 逐次摆成根视图的 bounds（NSValue 直接当 frame 塞，origin 一并带上）：
     * 不管 root 在窗口里是什么坐标，锚点都与 App 界面完全重合 */
    if let (Ok(kf), Ok(kb)) = (CString::new("frame"), CString::new("bounds")) {
        let key_f: *mut AnyObject =
            msg_send![class!(NSString), stringWithUTF8String: kf.as_ptr()];
        let key_b: *mut AnyObject =
            msg_send![class!(NSString), stringWithUTF8String: kb.as_ptr()];
        let boxed: *mut AnyObject = msg_send![root_view, valueForKey: &*key_b];
        if !key_f.is_null() && !boxed.is_null() {
            let v: *mut AnyObject = msg_send![child, view];
            if !v.is_null() {
                let _: () = msg_send![v, setValue: &*boxed forKey: &*key_f];
            }
        }
    }
    child
}

/// 复核分享面板的几何，**只记日志，绝不收面板**。
#[cfg(target_os = "ios")]
unsafe fn verify_sheet(app: &tauri::AppHandle, av: *mut AnyObject) {
    use objc2::{class, msg_send};

    if av.is_null() {
        return;
    }
    /* 已经被收掉（用户点了取消 / 选完目标 App）—— 正常路径，不用管。
     * 但要留一条日志：batch13 之前这里静默早退，日志里 check 一条都没有，
     * 我们一直不知道「面板到底挂没挂上」——这个盲区让排查多走了三轮弯路。
     *
     * presentingViewController 读到 nil 不直接下结论：batch14 真机上 pv 为 nil
     * 而面板明明能用——presenting 链条在 popover 适配下不可靠。改用面板视图
     * 自己的 window 说话：有 window = 挂上了，没有 = 真被收掉了。 */
    let pv: *mut AnyObject = msg_send![av, presentingViewController];
    let v0: *mut AnyObject = msg_send![av, view];
    let wn0: *mut AnyObject = if v0.is_null() {
        std::ptr::null_mut()
    } else {
        msg_send![v0, window]
    };
    if pv.is_null() && wn0.is_null() {
        /* 面板没挂上。若是专窗路径且专窗还亮着（present 被系统静默拒绝），
         * 立刻收专窗、还原主窗口为 key——透明专窗挡着 App 一切触摸，绝不能留。 */
        let pw = SHARE_WIN.load(std::sync::atomic::Ordering::SeqCst) as *mut AnyObject;
        if !pw.is_null() {
            let hidden: bool = msg_send![pw, isHidden];
            if !hidden {
                let _: () = msg_send![pw, setHidden: true];
                let base = SHARE_BASE.load(std::sync::atomic::Ordering::SeqCst) as *mut AnyObject;
                if !base.is_null() {
                    let _: () = msg_send![base, makeKeyAndVisible];
                }
                crate::append_log(app, "share: check present 被拒，专窗已收、主窗已还原");
            }
        }
        crate::append_log(app, "share: check presenting=0 且面板无 window（未挂载或已收起）");
        return;
    }
    let v: *mut AnyObject = if v0.is_null() { return; } else { v0 };
    let vd = obj_desc(v, "frame");
    let wn: *mut AnyObject = msg_send![v, window];
    let wd = if wn.is_null() {
        String::new()
    } else {
        obj_desc(wn, "frame")
    };
    let scr: *mut AnyObject = msg_send![class!(UIScreen), mainScreen];
    let sd = if scr.is_null() {
        String::new()
    } else {
        obj_desc(scr, "bounds")
    };
    let f = nums_of(&vd);
    let s = nums_of(&sd);
    crate::append_log(
        app,
        &format!("share: check vc={vd} win={wd} screen={sd}"),
    );
    if f.len() < 4 || s.len() < 4 {
        return;
    }
    let (x, y, w, h) = (f[0], f[1], f[2], f[3]);
    let (sw, sh) = (s[2], s[3]);
    /* 读不到实际尺寸（远程视图控制器的 view 有时是零尺寸）时只记日志、绝不动手：
     * 误判一次就会让面板 1.4 秒后自己消失，那比窄更难解释。 */
    if w <= 1.0 || h <= 1.0 {
        return;
    }
    /* **不再自动收起。** batch15 真机实测：面板贴右时 x 必然大于屏宽 20%，
     * 这里的 dismiss 把明明还能用的面板在 1.4 秒后自己关掉了——用户看到的
     * 就是「面板弹出来过几秒自己消失」。几何数据只落日志；贴边本身由
     * 分享专窗（scene 绑定正确 + frame=屏幕）从根上治。 */
    let bad = w < sw * 0.6 || x > sw * 0.2 || y + h > sh + 2.0;
    if bad {
        crate::append_log(app, "share: 面板几何不对（贴边/溢出），只记录不处置");
    }
}

/// 读一扇窗口 / 屏幕 / 视图的宽度（只用于挑窗口与日志对比）。
#[cfg(target_os = "ios")]
unsafe fn obj_width(obj: *mut AnyObject, key: &str) -> f64 {
    let nums = nums_of(&obj_desc(obj, key));
    if nums.len() >= 2 {
        nums[nums.len() - 2]
    } else {
        0.0
    }
}

/// 用 KVC 抠一个矩形属性的原始描述，例如 `{{0, 0}, {402, 874}}`。
///
/// `CGRect` 是结构体，项目没引 `objc2-foundation`，结构体返回值没法直接 `msg_send`
/// 回来。`valueForKey:@"frame"` 会把它装箱成 `NSValue`，`description` 就是那个字符串。
#[cfg(target_os = "ios")]
unsafe fn obj_desc(obj: *mut AnyObject, key: &str) -> String {
    use objc2::{class, msg_send};

    if obj.is_null() {
        return String::new();
    }
    let key = match CString::new(key) {
        Ok(k) => k,
        Err(_) => return String::new(),
    };
    let key_obj: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: key.as_ptr()];
    if key_obj.is_null() {
        return String::new();
    }
    let val: *mut AnyObject = msg_send![obj, valueForKey: &*key_obj];
    if val.is_null() {
        return String::new();
    }
    let desc: *mut AnyObject = msg_send![val, description];
    if desc.is_null() {
        return String::new();
    }
    let cs: *const std::os::raw::c_char = msg_send![desc, UTF8String];
    if cs.is_null() {
        return String::new();
    }
    std::ffi::CStr::from_ptr(cs).to_string_lossy().to_string()
}

/// 从 `{{x, y}, {w, h}}` 这类描述里抠出所有数（顺序：x, y, w, h）。
#[cfg(target_os = "ios")]
fn nums_of(s: &str) -> Vec<f64> {
    s.split(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-'))
        .filter(|t| !t.is_empty() && *t != "-")
        .filter_map(|t| t.parse::<f64>().ok())
        .collect()
}

/// 分享面板专窗 —— 一扇我们自己造、场景绑定正确的 `UIWindow`。
///
/// 为什么需要它：主窗口的全局挂载歪（tao 官方 dance 只对「`UIApplicationMain`
/// 完成之前创建的窗口」执行，我们的窗口启动后才创建，从未享受过它），系统按
/// 「来源锚点」摆 popover 时算出的位置就落在屏幕外——面板贴右、底边溢出。
/// 而修主窗口挂载的两条路都被真机否决：运行期 `setScreen` 分享后进后台 1~5
/// 秒必崩（batch13/14）；启动时刻做直接把整个 App 搞成黑屏（batch16）。
///
/// 所以不修主窗口，给面板单独开一扇窗：显式 `setWindowScene:` 绑主窗口的
/// 场景（scene 坐标系天然正确）、frame 定死为屏幕 bounds、根视图透明。
/// 面板在这扇干净的窗口里弹出，摆位从根上不再依赖主窗口的挂载。
/// 面板收起后（completion 回调）专窗立刻藏回去、主窗口重新 `makeKeyAndVisible`，
/// 不挡 App 任何触摸；present 被系统静默拒绝时由 `verify_sheet` 在 1.4 秒内
/// 把专窗收掉还原主窗，同样不挡。
#[cfg(target_os = "ios")]
static SHARE_WIN: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// 专窗弹出时记录的主窗口地址；verify 里发现 present 被拒时用它还原主窗。
#[cfg(target_os = "ios")]
static SHARE_BASE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// 专窗里垫着的那张主窗口快照（UIImageView）。每次弹面板换一张新的，
/// 旧的先从专窗上摘掉。面板收起时随专窗一起藏，不用清理。
#[cfg(target_os = "ios")]
static SHARE_SNAP: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// 取（或造）分享专窗。造不了（主窗口没绑 scene）返回 null，调用方退回
/// 主窗口呈现的老路。
#[cfg(target_os = "ios")]
unsafe fn ensure_share_window(base: *mut AnyObject, scr: *mut AnyObject) -> *mut AnyObject {
    use objc2::{class, msg_send};

    if base.is_null() {
        return std::ptr::null_mut();
    }
    /* 复用旧专窗：scene 还和主窗口一致才算数（scene 重建过就作废重造） */
    let old = SHARE_WIN.load(std::sync::atomic::Ordering::SeqCst) as *mut AnyObject;
    if !old.is_null() {
        let s_old: *mut AnyObject = msg_send![old, windowScene];
        let s_base: *mut AnyObject = msg_send![base, windowScene];
        if !s_old.is_null() && !s_base.is_null() && s_old as usize == s_base as usize {
            return old;
        }
        let _: () = msg_send![old, setHidden: true];
        SHARE_WIN.store(0, std::sync::atomic::Ordering::SeqCst);
    }
    let scene: *mut AnyObject = msg_send![base, windowScene];
    if scene.is_null() {
        return std::ptr::null_mut();
    }
    let w: *mut AnyObject = msg_send![class!(UIWindow), alloc];
    let w: *mut AnyObject = msg_send![w, init];
    if w.is_null() {
        return std::ptr::null_mut();
    }
    let _: () = msg_send![w, setWindowScene: &*scene];
    /* 根视图透明：面板弹出时主窗口的内容从底下透出来，看起来还是「浮在 App 上」 */
    let vc: *mut AnyObject = msg_send![class!(UIViewController), alloc];
    let vc: *mut AnyObject = msg_send![vc, init];
    if vc.is_null() {
        return std::ptr::null_mut();
    }
    let v: *mut AnyObject = msg_send![vc, view];
    let clear: *mut AnyObject = msg_send![class!(UIColor), clearColor];
    if !v.is_null() && !clear.is_null() {
        let _: () = msg_send![v, setBackgroundColor: &*clear];
    }
    let _: () = msg_send![w, setRootViewController: &*vc];
    /* frame 定死为屏幕 bounds（KVC 装 NSValue，避免自己声明 CGRect/Encode） */
    if !scr.is_null() {
        if let (Ok(kf), Ok(kb)) = (CString::new("frame"), CString::new("bounds")) {
            let key_f: *mut AnyObject =
                msg_send![class!(NSString), stringWithUTF8String: kf.as_ptr()];
            let key_b: *mut AnyObject =
                msg_send![class!(NSString), stringWithUTF8String: kb.as_ptr()];
            let boxed: *mut AnyObject = msg_send![scr, valueForKey: &*key_b];
            if !key_f.is_null() && !key_b.is_null() && !boxed.is_null() {
                let _: () = msg_send![w, setValue: &*boxed forKey: &*key_f];
            }
        }
    }
    let _: () = msg_send![w, setHidden: true];
    SHARE_WIN.store(w as usize, std::sync::atomic::Ordering::SeqCst);
    w
}

/// 把主窗口当前画面截成一张图（返回挂着图的 `UIImageView`，失败返回 null）。
///
/// 为什么要它：专窗成为 key 窗口盖在主窗口上之后，真机（2026-12-14 截图）
/// 专窗底下看到的是黑的一片——主窗口的 WebView 内容并没有从透明专窗底下
/// 透出来。分享面板底黑看起来像「App 死了」。修主窗口层级是被真机三连否决
/// 的死路（运行期 setScreen 崩 / 启动 dance 黑屏），所以不修，改为**把主窗口
/// 的画面截一张图垫在专窗最底层**：面板浮在「App 的照片」上，视觉与原生
/// 分享一致；面板自己的浮层遮罩还会在上面压一层系统的暗化。
///
/// 为什么用 `UIGraphicsImageRenderer` + `drawViewHierarchyInRect:`：
/// `renderInContext:` 抓不到 WKWebView（进程外渲染）；`drawViewHierarchy`
 /// 是官方快照通道，能抓到。全程 ObjC 消息，不新增 C 符号链接负担
/// （`UIGraphicsBeginImageContextWithOptions` 那族是 C 函数，链接不去保准）。
/// `afterScreenUpdates:NO`：只取当前帧，不逼 WebView 重排（NO 不会闪）。
///
/// 只读渲染，不碰主窗口的视图层级——这正是 batch16 教训划下的红线。
#[cfg(target_os = "ios")]
unsafe fn snapshot_main_view(base: *mut AnyObject) -> *mut AnyObject {
    use objc2::{class, msg_send};

    if base.is_null() {
        return std::ptr::null_mut();
    }
    let mvc: *mut AnyObject = msg_send![base, rootViewController];
    if mvc.is_null() {
        return std::ptr::null_mut();
    }
    let mv: *mut AnyObject = msg_send![mvc, view];
    if mv.is_null() {
        return std::ptr::null_mut();
    }
    /* 尺寸从 KVC 描述里抠（本文件的既有惯例：结构体返回值不直接 msg_send） */
    let bn = nums_of(&obj_desc(mv, "bounds"));
    if bn.len() < 4 || bn[2] <= 1.0 || bn[3] <= 1.0 {
        return std::ptr::null_mut();
    }
    let rect = CGRectRaw {
        x: 0.0,
        y: 0.0,
        w: bn[2],
        h: bn[3],
    };

    let fmt: *mut AnyObject = msg_send![class!(UIGraphicsImageRendererFormat), defaultFormat];
    if fmt.is_null() {
        return std::ptr::null_mut();
    }
    let r: *mut AnyObject = msg_send![class!(UIGraphicsImageRenderer), alloc];
    let r: *mut AnyObject = msg_send![r, initWithFormat: &*fmt];
    if r.is_null() {
        return std::ptr::null_mut();
    }
    let mv_addr = mv as usize;
    let blk = block2::StackBlock::new(move |rctx: *mut AnyObject| {
        let mv2 = mv_addr as *mut AnyObject;
        let _ok: bool = msg_send![
            mv2,
            drawViewHierarchyInRect: rect,
            afterScreenUpdates: 0i8
        ];
        let _ = rctx;
    });
    let img: *mut AnyObject = msg_send![r, imageWithActions: &blk];
    if img.is_null() {
        return std::ptr::null_mut();
    }
    let iv: *mut AnyObject = msg_send![class!(UIImageView), alloc];
    let iv: *mut AnyObject = msg_send![iv, initWithImage: &*img];
    if iv.is_null() {
        return std::ptr::null_mut();
    }
    /* 快照不吃触摸：整块画面都让给面板手势 */
    let _: () = msg_send![iv, setUserInteractionEnabled: 0i8];
    iv
}
