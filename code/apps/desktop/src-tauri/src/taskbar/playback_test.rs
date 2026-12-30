//! 单独运行。用测试标识和两段静音文件验证完整的前端恢复、单实例转发和原生播放。
use super::{dispatch, take_taskbar_actions, FLAG};
use crate::{browser_args, db, lyrics_visible, player::Player};
use std::{process::Command, time::Duration};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_store::StoreExt;

#[test]
#[ignore = "需要 Windows 桌面、音频输出及带 tauri/custom-protocol 的前端构建"]
fn taskbar_controls_hidden_player() {
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = "cn.shuyin.taskbar-playback-test".into();
    let app = tauri::Builder::default().any_thread()
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            // 子进程也用此测试程序，去掉 libtest 自己的开关，保留快捷方式参数。
            if let Some(i) = args.iter().position(|s| s == "--") {
                dispatch(app, &args[i..]);
            }
        }))
        .plugin(tauri_plugin_store::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            super::take_taskbar_actions, super::take_taskbar_play, crate::get_tracks,
            crate::player_state, crate::play_file,
            crate::pause, crate::resume, crate::lyrics_open, crate::lyrics_hide, crate::lyrics_visible,
        ])
        .build(context).unwrap();
    let wav = [0, 1].map(|i| {
        std::env::current_dir().unwrap().join(format!("target/taskbar-{}-{i}.wav", std::process::id()))
    });
    let files = wav.clone();
    let code = app.run_return(move |app, event| {
        if !matches!(event, tauri::RunEvent::Ready) { return; }
        // 第二个实例应被插件接管并退出，绝不继续拉起新的子进程。
        if std::env::args().any(|s| s == FLAG) { app.exit(1); return; }
        let store = app.store_builder("settings.json").disable_auto_save().build().unwrap();
        store.clear();
        store.set("app.launched", true);
        store.set("player.lastTrackId", "0");
        store.set("player.lastPosition", 5);
        store.set("player.autoResume", false);
        store.set("queue.tracks", serde_json::json!([0, 1].map(|i| {
            db::tests::write_test_wav(&files[i], 44_100, 60);
            serde_json::json!({
                "id": i.to_string(), "title": "test", "artist": "", "album": "",
                "duration": 60, "path": files[i], "format": "wav"
            })
        })));
        app.manage(db::init_db(app).unwrap());
        app.manage(Player::new().unwrap());
        // 首次订阅时两条歌词命令会同批到达，必须先开再关。
        for action in ["playpause", "lyrics", "lyrics"] {
            assert!(dispatch(app, &["app".into(), FLAG.into(), action.into()]));
        }
        let main = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
            .additional_browser_args(browser_args()).visible(false).build().unwrap();
        let handle = app.clone();
        std::thread::spawn(move || {
            let player = handle.state::<Player>();
            let mut step = 0;
            let mut first_play = None;
            let mut dropped_end = false;
            let mut sleeping_since = None;
            for _ in 0..120 {
                std::thread::sleep(Duration::from_millis(250));
                // 和正式广播一样，曲终只发一次。
                let s = player.snapshot();
                if s.duration == 0.0 { continue; }
                if step == 10 && s.index == 1 && s.ended {
                    // 模拟 WebView 漏收一次性曲终通知，必须由轮询接回第 0 首。
                    dropped_end = true;
                } else {
                    let _ = handle.emit("player://state", &s);
                }
                if main.is_visible().unwrap_or(true) { break; }
                if s.playing { first_play.get_or_insert(s.position); }
                if s.ended {
                    println!("end index={} want={} step={step}", s.index, s.want);
                }
                let action = match step {
                    0 if s.index == 0 && s.playing && s.position > 5.2
                        && store.get("lyrics.visible") == Some(false.into())
                        && !lyrics_visible(handle.clone()) => "playpause",
                    1 if !s.playing => "next",
                    2 if s.index == 1 && s.playing => "prev",
                    3 if s.index == 0 && s.playing => "lyrics",
                    4 if lyrics_visible(handle.clone()) => "lyrics",
                    5 if !lyrics_visible(handle.clone()) => "playpause",
                    // 任务栏由前端暂停，托盘直接调用原生恢复。继续播放到曲尾应接上下一首。
                    6 if !s.playing && !s.want => { step += 1; continue; }
                    7 if !s.playing && !s.want => {
                        crate::do_tray_action(&handle, "playpause");
                        step += 1;
                        continue;
                    }
                    8 if s.index == 0 && s.playing && s.want => {
                        player.seek(58.0);
                        step += 1;
                        continue;
                    }
                    9 if s.index == 1 && s.playing && s.position > 0.3 => {
                        println!("continued at index=1 position={:.2}", s.position);
                        player.seek(59.0);
                        step += 1;
                        continue;
                    }
                    10 if dropped_end && s.index == 0 && s.playing && s.position > 0.3 => {
                        println!("poll recovered index=0 position={:.2}", s.position);
                        crate::sleep::set_end_of_track();
                        player.seek(59.0);
                        step += 1;
                        continue;
                    }
                    11 if s.end_reason == Some("sleep") && !s.playing && !s.want && s.index == 0 => {
                        let since = sleeping_since.get_or_insert_with(std::time::Instant::now);
                        if since.elapsed() >= Duration::from_secs(7) { step += 1; break; }
                        continue;
                    }
                    11 if sleeping_since.is_some() => break,
                    _ => continue,
                };
                println!("taskbar {action} index={} playing={} position={:.2}", s.index, s.playing, s.position);
                let status = Command::new(std::env::current_exe().unwrap())
                    .args(["--ignored", "--exact", "taskbar::playback_test::taskbar_controls_hidden_player",
                           "--", FLAG, action])
                    .status();
                if !status.is_ok_and(|v| v.success()) { break; }
                step += 1;
            }
            let (index, playing, position, _) = player.state_lite();
            let pending = take_taskbar_actions().len();
            let restored = first_play.is_some_and(|pos| (4.8..8.0).contains(&pos));
            let visible = lyrics_visible(handle.clone());
            println!("taskbar step={step} index={index} playing={playing} position={position:.2} pending={pending} restored={restored} lyrics={visible}");
            player.stop();
            handle.exit(if step == 12 && pending == 0 && restored && !visible { 0 } else { 1 });
        });
    });
    for path in wav { let _ = std::fs::remove_file(path); }
    assert_eq!(code, 0);
}
