//! 只接受项目发布仓库的镜像。下载页由浏览器处理，不参与镜像下载。
use std::io::{Read, Seek, SeekFrom, Write};
use tauri::Url;

const MAX_BYTES: u64 = 512 * 1024 * 1024;
const DOWNLOAD_PAGE: &str = "https://shuyin.pages.dev/#download";

fn https(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
}

fn release(url: &Url) -> bool {
    let base = match url.host_str() {
        Some("github.com") => "/Kaikal/shuyin/releases/download/",
        Some("gitee.com") => "/ghpgitee/shuyin-update/releases/download/",
        _ => return false,
    };
    let Some((tag, file)) = url
        .path()
        .strip_prefix(base)
        .and_then(|p| p.split_once('/'))
    else {
        return false;
    };
    https(url)
        && !tag.is_empty()
        && !file.contains('/')
        && file.to_ascii_lowercase().ends_with(".dmg")
}

pub(super) fn links(feed: &serde_json::Value) -> (String, Vec<String>) {
    let mut urls = Vec::new();
    let mut page = DOWNLOAD_PAGE.to_owned();
    for key in ["macos_url", "macos_url_alt", "url"] {
        let Some(raw) = feed.get(key).and_then(|v| v.as_str()) else {
            continue;
        };
        let Ok(url) = Url::parse(raw.trim()) else {
            continue;
        };
        if release(&url) {
            if !urls.iter().any(|v| v == url.as_str()) {
                urls.push(url.to_string());
            }
        } else if key == "url" && https(&url) && url.host_str() == Some("shuyin.pages.dev") {
            page = url.to_string();
        }
    }
    (page, urls)
}

fn allowed_redirect(origin: &Url, next: &Url) -> bool {
    https(next)
        && (release(next)
            || matches!(
                (origin.host_str(), next.host_str()),
                (
                    Some("github.com"),
                    Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com")
                ) | (
                    Some("gitee.com"),
                    Some("gitee.com" | "gitee.com.cn" | "giteeusercontent.com")
                )
            ))
}

fn download(raw: &str) -> Result<ureq::Response, String> {
    let origin = Url::parse(raw).map_err(|_| "无效的下载地址")?;
    if !release(&origin) {
        return Err("镜像来源不受信任".into());
    }
    let tls = ureq::native_tls::TlsConnector::new().map_err(|_| "无法初始化安全连接")?;
    let agent = ureq::AgentBuilder::new()
        .tls_connector(std::sync::Arc::new(tls))
        .redirects(0)
        .build();
    let mut url = origin.clone();
    for _ in 0..=5 {
        let resp = agent
            .get(url.as_str())
            .timeout(std::time::Duration::from_secs(180))
            .call()
            .map_err(|_| "镜像下载失败")?;
        if matches!(resp.status(), 301 | 302 | 303 | 307 | 308) {
            url = resp
                .header("Location")
                .and_then(|location| url.join(location).ok())
                .filter(|next| allowed_redirect(&origin, next))
                .ok_or("镜像跳转地址不受信任")?;
            continue;
        }
        if resp.status() != 200
            || resp.content_type().starts_with("text/")
            || resp
                .header("Content-Length")
                .and_then(|v| v.parse::<u64>().ok())
                .is_some_and(|n| n > MAX_BYTES)
        {
            return Err("下载地址未返回有效镜像".into());
        }
        return Ok(resp);
    }
    Err("镜像下载跳转过多".into())
}

// hdiutil create -format UDZO 生成的 UDIF 在末尾有固定 512 字节的 koly 块。
fn save_image(reader: impl Read, file: &mut (impl Write + Read + Seek)) -> Result<(), String> {
    let n = std::io::copy(&mut reader.take(MAX_BYTES + 1), file).map_err(|_| "镜像下载中断")?;
    if n <= 512 || n > MAX_BYTES {
        return Err("镜像大小异常".into());
    }
    let mut magic = [0; 4];
    file.seek(SeekFrom::End(-512))
        .and_then(|_| file.read_exact(&mut magic))
        .map_err(|_| "无法读取镜像")?;
    if magic != *b"koly" {
        return Err("下载内容不是 DMG 镜像".into());
    }
    Ok(())
}

pub(super) fn mount(urls: Vec<String>) -> Result<(), String> {
    let mut error = "没有可用的镜像地址".to_owned();
    for url in urls.into_iter().take(3) {
        let response = match download(&url) {
            Ok(response) => response,
            Err(e) => {
                error = e;
                continue;
            }
        };
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("shuyin-{stamp}.dmg"));
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .read(true)
            .open(&path)
            .map_err(|_| "无法创建临时镜像")?;
        let saved = save_image(response.into_reader(), &mut file);
        drop(file);
        let mounted = saved.and_then(|_| {
            let output = std::process::Command::new("/usr/bin/hdiutil")
                .args(["attach", "-readonly", "-verify", "-autoopen"])
                .arg(&path)
                .output()
                .map_err(|_| "无法启动磁盘映像工具")?;
            if !output.status.success() {
                return Err("镜像校验或挂载失败".into());
            }
            Ok(())
        });
        match mounted {
            Ok(()) => return Ok(()),
            Err(e) => {
                let _ = std::fs::remove_file(path);
                error = e;
            }
        }
    }
    Err(error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn page_is_not_an_image() {
        assert_eq!(
            links(&json!({"url": DOWNLOAD_PAGE})),
            (DOWNLOAD_PAGE.into(), vec![])
        );
        let fake = "https://github.com/other/repo/releases/download/v1/file.dmg";
        assert!(
            links(&json!({"macos_url": fake, "url": "https://example.org/a.dmg"}))
                .1
                .is_empty()
        );
    }

    #[test]
    fn release_and_redirects_must_be_trusted() {
        let dmg = "https://github.com/Kaikal/shuyin/releases/download/v2/player.dmg?download=1";
        let alt = "https://gitee.com/ghpgitee/shuyin-update/releases/download/v2/player.dmg";
        let feed = json!({"macos_url": dmg, "macos_url_alt": alt, "url": dmg});
        assert_eq!(
            links(&feed),
            (DOWNLOAD_PAGE.into(), vec![dmg.into(), alt.into()])
        );
        let source = Url::parse(dmg).unwrap();
        for bad in [
            "http://github.com/Kaikal/shuyin/releases/download/v1/file.dmg",
            "https://github.com.invalid/Kaikal/shuyin/releases/download/v1/file.dmg",
            "https://example.org/page?x=.dmg",
            "file:///tmp/test.dmg",
        ] {
            assert!(!allowed_redirect(&source, &Url::parse(bad).unwrap()));
        }
        assert!(allowed_redirect(
            &source,
            &Url::parse("https://release-assets.githubusercontent.com/file").unwrap()
        ));
    }

    #[test]
    fn rejects_html_and_truncated_images() {
        let check = |bytes: &[u8]| save_image(bytes, &mut std::io::Cursor::new(Vec::new()));
        assert!(check(b"<html>").is_err());
        let mut data = vec![0; 1024];
        assert!(check(&data).is_err());
        data[512..516].copy_from_slice(b"koly");
        assert!(check(&data).is_ok());
        assert!(check(&data[..1000]).is_err());
    }
}
