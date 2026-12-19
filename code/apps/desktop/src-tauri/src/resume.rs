//! 断点存档：进程被系统杀掉之后，下次打开接着上次的位置。
//!
//! 为什么需要（2026-12-11 用户报）：「长时间在后台播放，打开应用时它重新加载，
//! 当前播放着的音乐暂停了，又重新加载这首歌，从头开始播放」。
//!
//! 日志对得上：12:32:52 进后台，13:04:08 是一条**新的** `app.start` + `boot`
//! （Rust 进程新起），紧跟着 `player.resume.restore {"hadNative":false}` ——
//! iOS 把整个进程回收了，原生手里什么都没有，前端只能从 0 开始加载。
//!
//! 前端存的 `lastPosition` 只在它自己跑到的时候才写，进程被杀那一刻通常是
//! 几百毫秒到几秒之前的旧值，甚至根本没写。所以在**音频线程**里按 3 秒一次
//! 落一个极小的快照（`resume.json`），被杀之后前端醒来先读它：
//! 曲目下标 + 位置 + 时长 + 当时是否在播。
//!
//! 不写 `settings.json`：那是 tauri-plugin-store 的整文件内存副本，两边同时写
//! 必然互相覆盖（和 `history.rs` 同一个理由）。

use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// 数据根（`app_local_data_dir`），启动时注入
static DIR: OnceLock<PathBuf> = OnceLock::new();

/// 「断网等待」标志：取链被按断网处理、停在原地等网的那段时间为 true。
///
/// 写进快照（`netWait`）是为了跨进程存活：iOS 把进程回收之后再打开，前端
/// restore 看到的是「暂停态」快照（停原地时 `playing=false`），老逻辑就不
/// 自动续播，用户得手动按一下播放。可「停在原地等网」不是用户按的暂停——
/// 他要的是「网回来接着放」。带了这个标志，restore 时**无论 `autoResume`
/// 开关开没开都自动续**（这个开关默认是关的；用户从没按过暂停，不该被系统
/// 杀一次进程就变成暂停态）。用户真正按了暂停会当场清掉（见 `player.rs` 的
/// `Cmd::Pause { hold: true }`），不会把「我要停」误解成「我在等网」。
static NET_WAIT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 「整轮取链全废、非用户暂停」标志。
///
/// 和 `NET_WAIT` 分开：断网等待是「网回来就能接着放」，而整轮全废可能只是
/// 这批音源此刻都没有货（网络是通的）。两者在「用户回来该不该自动续播」
/// 这件事上结论一样，但语义必须分开——否则日志里分不清到底是网断了还是
/// 歌没货，下一次排查又得靠猜。
static STALLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn mark_net_wait(v: bool) {
    NET_WAIT.store(v, std::sync::atomic::Ordering::SeqCst);
    /*
     * **立刻落盘，不等下一次 `note`。**
     *
     * 2026-12-18 实锤：relay 判出断网、`mark_net_wait(true)` 之后，音频线程
     * 正卡在 `Cmd::Play` 的 `load_remote` 里（HTTP 首包 20 秒），tick 根本
     * 跑不到；等进程被 iOS 回收时，`resume.json` 里还是上一轮 `netWait=false`
     * 的快照（restore 日志 `snapNetWait:false`），用户回来又看到暂停态。
     * 标一翻转就写，最多丢几秒进度，但「自动续播」的资格不会丢。
     */
    flush();
}

pub fn net_wait() -> bool {
    NET_WAIT.load(std::sync::atomic::Ordering::SeqCst)
}

pub fn mark_stalled(v: bool) {
    STALLED.store(v, std::sync::atomic::Ordering::SeqCst);
    flush();
}

pub fn stalled() -> bool {
    STALLED.load(std::sync::atomic::Ordering::SeqCst)
}

pub fn set_dir(p: PathBuf) {
    let _ = DIR.set(p);
}

fn file_path() -> Option<PathBuf> {
    DIR.get().map(|d| d.join("resume.json"))
}

/// 写盘间隔。3 秒够细（被杀最多丢 3 秒进度），又不会把闪存写坏。
const EVERY: Duration = Duration::from_secs(3);

/// 上一次写盘的时刻、指纹和内容（`flush` 要拿它重写一份带新标记的快照）
struct LastNote {
    at: Instant,
    stamp: u64,
    index: usize,
    pos: f64,
    dur: f64,
    playing: bool,
}

static LAST: Mutex<Option<LastNote>> = Mutex::new(None);

/// 快照指纹：换歌 / 播放状态翻转 / 断网等待或整轮全废标记翻转，任一变化都立刻写盘。
fn stamp_of(index: usize, playing: bool, net_wait: bool, stalled: bool) -> u64 {
    ((index as u64) << 3)
        | ((u64::from(stalled)) << 2)
        | ((u64::from(net_wait)) << 1)
        | u64::from(playing)
}

fn write_snapshot(index: usize, pos: f64, dur: f64, playing: bool) {
    let Some(p) = file_path() else { return };
    /*
     * 标记在**落盘这一刻**读：`note` 和 `mark_net_wait`（relay 线程）可能并发，
     * 如果传进旧值，后写的 `note` 会把刚翻转的 `netWait=true` 又覆盖回 false。
     */
    let nw = net_wait();
    let st = stalled();
    let rec = serde_json::json!({
        "index": index,
        "pos": pos,
        "dur": dur,
        "playing": playing,
        "netWait": nw,
        "stalled": st,
        "at": chrono::Utc::now().timestamp_millis(),
    });
    /*
     * 先写同目录的临时文件再改名：iOS 在后台被杀时可能正写到一半，
     * 留下一个截断的 json 等于没有存档（改名是原子的）。
     */
    let tmp = p.with_extension("json.tmp");
    let body = rec.to_string();
    let ok = (|| -> std::io::Result<()> {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(body.as_bytes())?;
        f.sync_all()?;
        std::fs::rename(&tmp, &p)
    })();
    if ok.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

/// 记一次进度。
///
/// 只在**有可信位置**时写：位置 <= 0 且不是在播（刚加载 / 已停下很久）就跳过，
/// 免得把上一次的有效断点用 0 覆盖掉。
pub fn note(index: usize, pos: f64, dur: f64, playing: bool) {
    if dur < 5.0 || !pos.is_finite() || pos < 0.5 {
        return;
    }
    /*
     * 位置不能越过时长：换歌窗口里 `index` 还是旧歌、`duration` 已经先换成
     * 新歌的提示值（见 `HaltForSwitch` / `Cmd::Play`），两者一配就是「旧下标
     * + 新时长 + 旧位置」的畸形快照。restore 那边按这条去对歌只会对错，
     * 干脆不写——上一份有效快照比一份自相矛盾的新快照有用得多。
     */
    if pos > dur + 1.0 {
        return;
    }
    let nw = net_wait();
    let st = stalled();
    let stamp = stamp_of(index, playing, nw, st);
    {
        let mut g = LAST.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = g.as_ref() {
            /* 同一首歌、播放状态和标记都没变，就等满 3 秒再写 */
            if prev.stamp == stamp && prev.at.elapsed() < EVERY {
                return;
            }
        }
        *g = Some(LastNote {
            at: Instant::now(),
            stamp,
            index,
            pos,
            dur,
            playing,
        });
    }
    write_snapshot(index, pos, dur, playing);
}

/// 用上一份进度 + 当前标记立刻重写一次快照（绕过 3 秒节流）。
///
/// 给 `mark_net_wait` / `mark_stalled` 用：标记翻转时进程可能几秒后就被
/// 系统挂起，不能等下一次 tick。没有可信进度（还没放起来过）就什么也不写。
pub fn flush() {
    let (index, pos, dur, playing) = {
        let g = LAST.lock().unwrap_or_else(|e| e.into_inner());
        match g.as_ref() {
            Some(v) => (v.index, v.pos, v.dur, v.playing),
            None => return,
        }
    };
    write_snapshot(index, pos, dur, playing);
}

/// 读回存档（不删：下次被杀还要用）。
pub fn peek() -> Option<serde_json::Value> {
    let p = file_path()?;
    let text = std::fs::read_to_string(&p).ok()?;
    serde_json::from_str::<serde_json::Value>(&text).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resume_roundtrip_and_skips_degenerate_pos() {
        let dir = std::env::temp_dir().join(format!("syresume-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let _ = DIR.set(dir.clone());

        /* 没有可信位置：不写 */
        note(3, 0.0, 200.0, false);
        assert!(peek().is_none(), "位置 0 不该覆盖存档");

        note(3, 42.5, 200.0, true);
        let v = peek().expect("该写进去了");
        assert_eq!(v["index"], 3);
        assert!((v["pos"].as_f64().unwrap() - 42.5).abs() < 0.001);
        assert_eq!(v["playing"], true);

        /* 换歌：即使 3 秒没到也立刻写 */
        note(4, 1.2, 180.0, true);
        let v = peek().expect("换歌要立刻落地");
        assert_eq!(v["index"], 4);
        assert_eq!(v["netWait"], false);
        assert_eq!(v["stalled"], false);

        /* 断网等待标记翻转：立刻写盘（进程随时可能被回收，晚了快照就旧了） */
        mark_net_wait(true);
        let v = peek().expect("断网等待要立刻落地");
        assert_eq!(v["netWait"], true);
        assert_eq!(v["stalled"], false);
        /* 位置沿用上一份有效进度，不被标记翻转抹掉 */
        assert!((v["pos"].as_f64().unwrap() - 1.2).abs() < 0.001);
        mark_net_wait(false);

        /* 整轮全废：和断网等待分开记 */
        mark_stalled(true);
        let v = peek().expect("整轮全废要立刻落地");
        assert_eq!(v["netWait"], false);
        assert_eq!(v["stalled"], true);
        mark_stalled(false);

        /* 位置越过时长（换歌窗口的畸形组合）：不覆盖上一份有效快照 */
        note(5, 328.0, 267.0, false);
        let v = peek().expect("畸形快照不该写");
        assert_eq!(v["index"], 4);
        assert_eq!(v["stalled"], false);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
