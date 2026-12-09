//! 播放历史：**原生兜底**那半份。
//!
//! 为什么要有它：iOS 把 WebView 冻住之后，前端那条「`snapshot.playing` 变了就
//! `recordHistory`」的 effect **一行都不跑**。2026-12-09 的日志里，JS 侧的 trace
//! 从 `1796799182` 直接跳到 `1796801512`（39 分钟一片空白），而原生的 `pos=`
//! 一秒没断——用户听到的是「后台连放了一路，历史里一首都没记上」。
//!
//! 做法：原生只往一个**追加文件**里写一行 JSON（`history-pending.jsonl`），
//! 不碰 `settings.json`。那份文件是 tauri-plugin-store 的内存副本 + 整文件回写，
//! 两边同时写必然互相覆盖（而且前台那条路还在写）。前端醒来时把这份待办读走、
//! 并进正式历史、把文件删掉——「谁写谁清」，不存在两边抢同一份数据。
//!
//! 记的是「真的出声了的那一拍」（`Cmd::Play` 加载成功、`autoplay` 起播之后），
//! 和前端那条「`playing` 为真才记」是同一个口径。

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// 数据根（`app_local_data_dir`）。音频线程没有 AppHandle，一律启动时注入。
static DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn set_dir(p: PathBuf) {
    let _ = DIR.set(p);
}

fn file_path() -> Option<PathBuf> {
    DIR.get().map(|d| d.join("history-pending.jsonl"))
}

/// 同一首的写入间隔。
///
/// 一首歌放完再听一遍算「又听了一次」，但抢救式重载（中断恢复、换源重试、
/// 换音质）会在几秒内连着 load 同一个 id——那些不该记成一串，前端合并时
/// 反正也是按 id 去重留最新，这里先省掉这些无意义的行。
const DEDUPE: Duration = Duration::from_secs(120);

/// 上一次写过的那首（id + 时刻）。只在「真的开始播」时更新。
static LAST: Mutex<Option<(String, Instant)>> = Mutex::new(None);

/// 一首歌真的开始出声了：往待办文件里追加一行。
///
/// 字段名和前端 `FavRec` 对齐（`id/name/artist/album/duration/img/source/at`），
/// 合并那条路不用再做一层映射。
#[allow(clippy::too_many_arguments)]
pub fn note_start(id: &str, name: &str, artist: &str, album: &str, dur: f64, img: &str, source: &str) {
    if id.is_empty() {
        return;
    }
    if let Ok(mut last) = LAST.lock() {
        if let Some((lid, at)) = last.as_ref() {
            if lid == id && at.elapsed() < DEDUPE {
                return;
            }
        }
        *last = Some((id.to_string(), Instant::now()));
    }
    let Some(p) = file_path() else { return };
    let rec = serde_json::json!({
        "id": id,
        "name": name,
        "artist": artist,
        "album": album,
        "duration": dur,
        "img": img,
        "source": source,
        "at": chrono::Utc::now().timestamp_millis(),
    });
    let line = format!("{rec}\n");
    let ok = (|| -> std::io::Result<()> {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&p)?;
        f.write_all(line.as_bytes())
    })();
    if ok.is_err() {
        return;
    }
    cap(&p);
}

/// 文件别无限长：几十 KB 之后只留最后 200 行。
///
/// 正常情况下前端一醒来就取走了，这个上限只防「连夜放到天亮」那种极端情况。
fn cap(p: &Path) {
    let Ok(meta) = std::fs::metadata(p) else { return };
    if meta.len() < 64 * 1024 {
        return;
    }
    let Ok(text) = std::fs::read_to_string(p) else {
        return;
    };
    let lines: Vec<&str> = text.lines().collect();
    if lines.len() <= 200 {
        return;
    }
    let mut tail = lines[lines.len() - 200..].join("\n");
    tail.push('\n');
    let _ = std::fs::write(p, tail);
}

/// 前端醒来时把待办取走（读完整份文件后删掉）。
pub fn take_pending() -> Vec<serde_json::Value> {
    let Some(p) = file_path() else {
        return Vec::new();
    };
    let Ok(text) = std::fs::read_to_string(&p) else {
        return Vec::new();
    };
    let _ = std::fs::remove_file(&p);
    text.lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_roundtrip() {
        let dir = std::env::temp_dir().join(format!("syhist-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let _ = DIR.set(dir.clone());
        note_start("online:wy:1", "甲", "乙", "", 200.0, "", "wy");
        /* 同 id 在去重窗口内不重复写 */
        note_start("online:wy:1", "甲", "乙", "", 200.0, "", "wy");
        note_start("online:wy:2", "丙", "丁", "", 100.0, "", "wy");
        let v = take_pending();
        assert_eq!(v.len(), 2);
        assert_eq!(v[0]["id"], "online:wy:1");
        assert_eq!(v[1]["name"], "丙");
        /* 取过一次就清空 */
        assert!(take_pending().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
