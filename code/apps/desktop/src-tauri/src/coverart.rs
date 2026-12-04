//! 封面本地化：给系统媒体卡（锁屏 / 控制中心）的 `MPMediaItemArtwork` 用。
//!
//! 原生自己接下一首（后台 JS 已经冻住）时手里只有封面**网址**，而
//! `MPMediaItemArtwork` 只吃内存里的图 / 本地文件，**不认 http**。所以这里把
//! 封面下载（或直接读本地缓存文件）→ 存一份到临时目录 → 把本地路径交给系统卡。
//!
//! 缓存按封面地址记，一首歌只下载一次（同一张封面在列表里被反复问到）。

use std::collections::HashMap;
use std::io::Read;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

/// 封面不能超过这么大，否则不像是封面（也防着被塞一个音频文件）
const MAX_BYTES: usize = 8 * 1024 * 1024;

#[derive(Clone)]
pub struct Art {
    /// 原图落在磁盘上的路径（`MPMediaItemArtwork` 吃这个）
    pub path: String,
}

static MEMO: OnceLock<Mutex<HashMap<String, Option<Art>>>> = OnceLock::new();

fn memo() -> &'static Mutex<HashMap<String, Option<Art>>> {
    MEMO.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 把封面地址（本地路径或 http(s) 网址）变成可用的图。
///
/// 失败返回 None——调用方该继续往下走，不能因为一张封面卡住播放。
pub fn resolve(cover: &str) -> Option<Art> {
    let cover = cover.trim();
    if cover.is_empty() {
        return None;
    }
    if let Ok(g) = memo().lock() {
        if let Some(hit) = g.get(cover) {
            return hit.clone();
        }
    }
    let art = build(cover);
    if let Ok(mut g) = memo().lock() {
        /* 只记成功的和「明确的本地文件缺失」；网络失败不记，下次还能重试 */
        if art.is_some() || !is_remote(cover) {
            g.insert(cover.to_string(), art.clone());
        }
        /* 别让这张表无限长（一张封面 ≈ 一个路径 + 3KB 字符串） */
        if g.len() > 256 {
            g.clear();
        }
    }
    art
}

/// 一张「没有封面」时用的中立占位图（深灰渐变 + 一道圆环），生成一次后落盘复用。
///
/// 为什么需要它：`MPNowPlayingInfoCenter` 的 nowPlayingInfo 是**整份覆盖**的，
/// 某一次推过去的字典里没有 `artwork`，系统卡上原本那张图就被抹掉了。
/// 原生接歌那一刻在后台，封面还没下到本地——这一推就是「无图」，
/// 用户看到的是「息屏亮屏后专辑封面不见了」（2026-12-04）。
/// 给一张中性的灰图，至少不会白成一块，也不会像「沿用上一首封面」那样张冠李戴。
pub fn placeholder() -> Option<String> {
    let dir = std::env::temp_dir().join("shuyin-art");
    std::fs::create_dir_all(&dir).ok()?;
    let path = dir.join("placeholder.png");
    if std::fs::metadata(&path).map(|m| m.len() > 0).unwrap_or(false) {
        return Some(path.to_string_lossy().to_string());
    }
    const N: u32 = 512;
    let c = N as f32 / 2.0;
    let mut img = image::RgbaImage::new(N, N);
    for (x, y, px) in img.enumerate_pixels_mut() {
        let dx = x as f32 + 0.5 - c;
        let dy = y as f32 + 0.5 - c;
        /* 归一化半径：0 = 正中，1 = 四角 */
        let r = (dx * dx + dy * dy).sqrt() / c;
        /* 径向渐变底：中心略亮，压着锁屏的纯黑背景也不至于看不见 */
        let mut v = 0.17 - 0.07 * r.min(1.0);
        /* 一圈细环，给个「这里是封面位」的暗示 */
        if (r - 0.42).abs() < 0.012 {
            v = 0.60;
        }
        let b = (v * 255.0).round().clamp(0.0, 255.0) as u8;
        *px = image::Rgba([b, b, b.saturating_add(6), 255]);
    }
    image::DynamicImage::ImageRgba8(img)
        .save_with_format(&path, image::ImageFormat::Png)
        .ok()?;
    Some(path.to_string_lossy().to_string())
}

fn is_remote(s: &str) -> bool {
    s.starts_with("http://") || s.starts_with("https://")
}

/// 只看**已经在本地**的那一份，绝不下载。
///
/// 给 `MPMediaItemArtwork` 那条同步路径用：系统卡片的 meta 是在命令线程上
/// 直接应用的，那里不能等一次网络。命中（我们之前接过这首、图已经落盘）
/// 就有封面，没命中就维持现状——不丢图，也不卡界面。
pub fn lookup(cover: &str) -> Option<Art> {
    let cover = cover.trim();
    if cover.is_empty() {
        return None;
    }
    if let Ok(g) = memo().lock() {
        if let Some(hit) = g.get(cover) {
            return hit.clone();
        }
    }
    if !is_remote(cover) {
        return resolve(cover);
    }
    let path = disk_path(cover);
    if !path.is_file() {
        return None;
    }
    if !std::fs::metadata(&path).map(|m| m.len() > 0).unwrap_or(false) {
        return None;
    }
    let art = Art {
        path: path.to_string_lossy().to_string(),
    };
    if let Ok(mut g) = memo().lock() {
        g.insert(cover.to_string(), Some(art.clone()));
    }
    Some(art)
}

fn build(cover: &str) -> Option<Art> {
    let bytes = if is_remote(cover) {
        fetch(cover)?
    } else {
        let b = std::fs::read(cover).ok()?;
        if b.is_empty() || b.len() > MAX_BYTES {
            return None;
        }
        b
    };
    if bytes.is_empty() || bytes.len() > MAX_BYTES {
        return None;
    }
    let path = if is_remote(cover) {
        cache_to_disk(cover, &bytes)?
    } else {
        cover.to_string()
    };
    Some(Art { path })
}

fn fetch(url: &str) -> Option<Vec<u8>> {
    let resp = crate::net::agent()
        .get(url)
        .timeout(Duration::from_secs(6))
        .call()
        .ok()?;
    let mut out = Vec::new();
    resp.into_reader()
        .take(MAX_BYTES as u64)
        .read_to_end(&mut out)
        .ok()?;
    Some(out)
}

/// 原图落盘（`MPMediaItemArtwork` 只吃本地文件）。
fn cache_to_disk(url: &str, bytes: &[u8]) -> Option<String> {
    let dir = std::env::temp_dir().join("shuyin-art");
    std::fs::create_dir_all(&dir).ok()?;
    let path = disk_path(url);
    /* 已经写过就不重复写（同一张封面会被问很多次） */
    if !path.is_file() {
        std::fs::write(&path, bytes).ok()?;
    }
    Some(path.to_string_lossy().to_string())
}

/// 某张封面在临时目录里的落点（按地址哈希，同一张图永远是同一个文件名）。
fn disk_path(url: &str) -> std::path::PathBuf {
    std::env::temp_dir()
        .join("shuyin-art")
        .join(format!("{:016x}.img", fnv1a(url.as_bytes())))
}

fn fnv1a(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_cover_is_none() {
        assert!(resolve("").is_none());
        assert!(resolve("   ").is_none());
    }

    /// 占位图必须生成得出来、且是一张真图（不是 0 字节）。
    /// 它只在「真封面拿不到」时兜底，生成失败也不该让播放停下——所以这里
    /// 只断言一次生成成功，调用方那边是 `Option` 兜住的。
    #[test]
    fn placeholder_is_generated() {
        let p = placeholder().expect("占位图应该能生成");
        assert!(std::path::Path::new(&p).is_file());
        assert!(std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0) > 1000);
        /* 第二次直接命中磁盘那份 */
        assert_eq!(placeholder().as_deref(), Some(p.as_str()));
        /* 能当封面用（artwork 走的就是这条） */
        assert!(resolve(&p).is_some());
    }

    #[test]
    fn missing_local_file_is_none() {
        assert!(resolve("/tmp/definitely-not-here-shuyin.jpg").is_none());
    }

    #[test]
    fn local_file_returns_path() {
        let dir = std::env::temp_dir().join("shuyin-cover-test");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("c.png");
        let img = image::RgbImage::from_fn(96, 96, |x, y| image::Rgb([x as u8, y as u8, 90]));
        let mut f = std::fs::File::create(&p).unwrap();
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut f, image::ImageFormat::Png)
            .unwrap();
        drop(f);
        let art = resolve(&p.to_string_lossy()).expect("本地封面应该读得到");
        assert_eq!(art.path, p.to_string_lossy());
        /* 第二遍走缓存，结果一致 */
        let again = resolve(&p.to_string_lossy()).unwrap();
        assert_eq!(again.path, art.path);
    }
}
