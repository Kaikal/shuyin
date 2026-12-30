//! 单独运行，使用隔离的标识、模拟队列和本地 WebView2 资源。
use super::*;
use tauri_plugin_store::StoreExt;

fn wait_for(step: &str, mut condition: impl FnMut() -> bool) {
    let start = Instant::now();
    while !condition() {
        assert!(start.elapsed() < Duration::from_secs(6), "timeout: {step}");
        std::thread::sleep(Duration::from_millis(80));
    }
    println!("ok: {step}");
}

fn check(win: &WebviewWindow, expression: &str) -> bool {
    let (tx, rx) = std::sync::mpsc::channel();
    win.eval_with_callback(format!("Boolean({expression})"), move |v| {
        let _ = tx.send(v);
    }).unwrap();
    rx.recv_timeout(Duration::from_secs(3)).unwrap() == "true"
}

fn exercise_windows(app: &AppHandle, main: &WebviewWindow) {
    wait_for("home only", || check(main, r#"
        document.querySelector('.page-slot[data-page="home"] .page-keep > *') &&
        !document.querySelector('.page-slot:not([data-active]) > *, .q-row')
    "#));
    assert_eq!(app.webview_windows().len(), 1);
    for _ in 0..2 {
        main.eval(r#"document.querySelector('button[aria-label="播放列表"]').click()"#).unwrap();
        wait_for("restore 500 rows", || check(main, "document.querySelectorAll('.q-row').length === 500"));
        main.eval(r#"document.querySelector('button[aria-label="关闭播放列表"]').click()"#).unwrap();
        wait_for("release rows", || check(main, "!document.querySelector('.q-row')"));
    }
    main.eval("document.querySelectorAll('.sb-nav button')[1].click()").unwrap();
    wait_for("mount search", || check(main, r#"document.querySelector('[data-page="search"] input')"#));
    main.eval(r#"window.testSearch = document.querySelector('[data-page="search"] input')
        document.querySelectorAll('.sb-nav button')[4].click()"#).unwrap();
    let toggle = r#"document.querySelector('button[aria-label="桌面灵动岛"]')"#;
    wait_for("settings and retained search", || check(main, &format!("{toggle} && window.testSearch.isConnected")));
    main.hide().unwrap();
    let store = app.store("settings.json").unwrap();
    for pinned in [false, true] {
        main.eval(format!("{toggle}.click()")).unwrap();
        wait_for("island enabled", || store.get("desktopIsland.visible") == Some(true.into()));
        let win = app.get_webview_window("island").unwrap();
        wait_for("island ready", || check(&win, "document.querySelector('.desktop-island')"));
        win.eval(r#"document.querySelector('.desktop-island').dispatchEvent(
            new PointerEvent('pointerover', { bubbles:true }))"#).unwrap();
        wait_for("expanded", || check(&win, r#"
            innerWidth >= 340 && document.querySelector('[data-mode="expanded"]') &&
            !document.querySelector('.di-surface').getAnimations().length
        "#));
        if pinned {
            win.eval("document.querySelector('.di-pin').click()").unwrap();
            wait_for("pinned", || check(&win, r#"document.querySelector('.di-pin[aria-pressed="true"]')"#));
        }
        // 命中测试必须等动画结束，透明装饰层在淡入过程中和结束后的层叠顺序不同。
        win.eval(r#"(() => {
            const r = document.querySelector('.di-close').getBoundingClientRect()
            const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
            hit.dispatchEvent(new MouseEvent('click', {bubbles:true}))
        })()"#).unwrap();
        wait_for("island closed and saved", || {
            app.get_webview_window("island").is_none()
                && store.get("desktopIsland.visible") == Some(false.into())
                && check(main, &format!("{toggle}.getAttribute('aria-checked') === 'false'"))
        });
        assert!(!main.is_visible().unwrap());
    }

    // 使用置顶模式验证音乐桌面，不在测试中挂载用户的桌面壁纸层。
    for (label, open, close, selector) in [
        ("lyrics", "lyrics_open", "lyrics_hide", ".dl-body"),
        ("musicdesk", "musicdesk_open", "musicdesk_close", ".md-root"),
        ("musiclock", "desk_lock_enter", "desk_lock_exit", ".md-clock"),
    ] {
        for _ in 0..2 {
            main.eval(format!("window.__TAURI_INTERNALS__.invoke('{open}', {{layer:'top'}})")).unwrap();
            wait_for(open, || app.get_webview_window(label).is_some_and(|win| {
                win.is_visible().unwrap() && check(&win, &format!("document.querySelector('{selector}')"))
            }));
            main.eval(format!("window.__TAURI_INTERNALS__.invoke('{close}')")).unwrap();
            wait_for(close, || app.get_webview_window(label).is_none());
        }
    }

    for _ in 0..2 {
        show_tray_menu(app, (600.0, 700.0));
        wait_for("tray sized and visible", || app.get_webview_window("tray").is_some_and(|win| {
            win.is_visible().unwrap() && check(&win, r#"
                document.querySelector('.tmwrap')?.offsetHeight <= innerHeight + 1 &&
                document.querySelector('.tmwrap')?.offsetWidth <= innerWidth + 1
            "#)
        }));
        tray_hide(app.clone());
        wait_for("tray hidden", || !app.get_webview_window("tray").unwrap().is_visible().unwrap());
    }
}

#[test]
#[ignore = "需要 Windows 桌面及带 tauri/custom-protocol 的本地前端构建"]
fn startup_and_auxiliary_windows() {
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = "cn.shuyin.window-lifecycle-test".into();
    let app = tauri::Builder::default().any_thread()
        .plugin(tauri_plugin_store::Builder::new().build())
        .manage(TrayLayout::default())
        .manage(TrayShownAt::default())
        .manage(LyricsState::default())
        .invoke_handler(tauri::generate_handler![
            crate::get_tracks, crate::player_state,
            crate::desktop_island_set, crate::desktop_island_resize,
            crate::lyrics_open, crate::lyrics_hide, crate::lyrics_visible, crate::lyrics_is_locked,
            crate::desk_lock_enter, crate::desk_lock_exit, crate::musicdesk_open, crate::musicdesk_close,
            crate::tray_state, crate::tray_fit, crate::tray_hide,
        ])
        .build(context).unwrap();
    let code = app.run_return(move |app, event| {
        if !matches!(event, tauri::RunEvent::Ready) { return; }
        let store = app.store_builder("settings.json").disable_auto_save().build().unwrap();
        store.clear();
        store.set("app.launched", true);
        store.set("ui.settingsPane", "shell");
        store.set("queue.tracks", (0..500).map(|i| serde_json::json!({
            "id": i.to_string(), "title": "test", "artist": "", "album": "",
            "duration": 60, "path": format!("test-{i}.wav"), "format": "wav"
        })).collect::<Vec<_>>());
        app.manage(db::init_db(app).unwrap());
        app.manage(Player::new().unwrap());
        let main = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
            .inner_size(1180.0, 760.0).decorations(false).focused(false)
            .additional_browser_args(browser_args()).build().unwrap();
        let handle = app.clone();
        std::thread::spawn(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                exercise_windows(&handle, &main);
            }));
            handle.exit(if result.is_ok() { 0 } else { 1 });
        });
    });
    assert_eq!(code, 0);
}
