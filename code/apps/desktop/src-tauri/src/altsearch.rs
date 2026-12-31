//! 原生侧跨平台兜底取链（后台 relay / 预取 / 同曲换源共用）。
//!
//! 背景：WebView 被系统冻住时，曲终接歌和锁屏切歌全部走原生 `player.rs`。以前
//! 原生只会拿当前曲的 `platform + raw` 去问音源脚本，原平台没资源或脚本对平台
//! 失败就整轮失败（2026-12-22 13:16《孤城》切下一首：网易平台在轻量源上超时，
//! 随后一路连跳到源冷却）。前端其实早就有「换平台搜同名歌」的兜底（`online.ts`
//! 的 `searchElsewhere`），原生一直缺这一层。
//!
//! 这里把前端的规则搬过来：
//!   · 四家平台搜索接口（kg / kw / wy / tx）并行搜，每家挑分数最高且过线的候选；
//!   · 打分与前端 `online.ts::scoreMatch` 同权重（歌名二元组 / 歌手 / 时长 /
//!     伴奏 / 版本错配），门槛 `MATCH_MIN = 68`；
//!   · 按分数从高到低最多试 3 个候选，再把候选平台的归一化 `raw` 交给音源脚本
//!     `host.resolve` 取链。
//!
//! 每条候选交给 `player.rs` 的统一校验逻辑。网页、试听或错版不能挡住后面的候选。

use std::collections::{HashMap, HashSet};
use std::time::Instant;

use serde_json::{Map, Value};

/// 与前端 `online.ts::FALLBACK_ORDER` 对齐（`mg` 目前没有可用的公开搜索接口，跳过）。
const FALLBACK_ORDER: [&str; 4] = ["kg", "kw", "wy", "tx"];
const PLATFORM_NAMES: [(&str, &str); 4] = [
    ("kg", "酷狗"),
    ("kw", "酷我"),
    ("wy", "网易云"),
    ("tx", "QQ"),
];
const MATCH_MIN: f64 = 68.0;
const SEARCH_TIMEOUT_MS: u64 = 3_500;
const MAX_ALT_TRIES: usize = 3;
const ALT_RESOLVE_BUDGET_MS: u64 = 5_000;

/// 跨平台搜索到并已取到链的结果。
#[derive(Clone)]
pub struct ResolvedAlt {
    pub url: String,
    pub platform: &'static str,
    pub title: String,
    pub duration: f64,
}

struct Target {
    name: String,
    singers: Vec<String>,
    interval: f64,
}

#[derive(Clone)]
struct SearchHit {
    platform: &'static str,
    name: String,
    interval: f64,
    raw: Value,
    score: f64,
}

fn platform_name(p: &str) -> &str {
    PLATFORM_NAMES
        .iter()
        .find(|(k, _)| *k == p)
        .map(|(_, v)| *v)
        .unwrap_or(p)
}

/* ------------------------------------------------------------------ */
/* 文本归一化 / 打分（与 online.ts、titleMatch.ts 同规则）              */
/* ------------------------------------------------------------------ */

fn clean_str(input: &str) -> String {
    let s = input
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">");
    // 还原字面量 \uXXXX（某些接口把中文转义成 ASCII）
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i] == '\\'
            && i + 5 < chars.len()
            && chars[i + 1] == 'u'
            && chars[i + 2..i + 6].iter().all(|c| c.is_ascii_hexdigit())
        {
            let hex: String = chars[i + 2..i + 6].iter().collect();
            if let Ok(code) = u32::from_str_radix(&hex, 16) {
                if let Some(ch) = char::from_u32(code) {
                    out.push(ch);
                    i += 6;
                    continue;
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    // 空白压成一个空格并 trim
    let mut collapsed = String::with_capacity(out.len());
    let mut in_space = false;
    for ch in out.chars() {
        if ch.is_whitespace() {
            if !in_space && !collapsed.is_empty() {
                collapsed.push(' ');
            }
            in_space = true;
        } else {
            collapsed.push(ch);
            in_space = false;
        }
    }
    collapsed.trim().to_string()
}

fn value_text(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => clean_str(s),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn get_text(o: &Map<String, Value>, keys: &[&str]) -> String {
    for k in keys {
        let v = o.get(*k);
        if !matches!(v, None | Some(Value::Null)) {
            let t = value_text(v);
            if !t.is_empty() {
                return t;
            }
        }
    }
    String::new()
}

fn get_text_raw(o: &Map<String, Value>, keys: &[&str]) -> String {
    for k in keys {
        if let Some(v) = o.get(*k) {
            if !matches!(v, Value::Null) {
                return value_text(Some(v));
            }
        }
    }
    String::new()
}

fn value_f64(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(0.0),
        _ => 0.0,
    }
}

/// 与 `http.ts::toSeconds` 相同：部分平台给毫秒（>10000 按毫秒算）。
fn to_seconds(v: Option<&Value>) -> f64 {
    let n = value_f64(v);
    if !n.is_finite() || n <= 0.0 {
        return 0.0;
    }
    if n > 10_000.0 {
        (n / 1000.0).round()
    } else {
        n.round()
    }
}

/// 与 `tx.ts::parseCnDuration` 相同：支持数字秒、`4分29秒`、`4:29`。
fn parse_cn_duration(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().filter(|x| x.is_finite()).map(|x| x.round().max(0.0)).unwrap_or(0.0),
        _ => {
            let s = value_text(v);
            if s.is_empty() {
                return 0.0;
            }
            if s.chars().all(|c| c.is_ascii_digit() || c == '.') {
                return s.parse::<f64>().map(|x| x.round().max(0.0)).unwrap_or(0.0);
            }
            if let Some(pos) = s.find('分') {
                let left = s[..pos].trim();
                let mut total = 0.0;
                if !left.is_empty() {
                    match left.parse::<f64>() {
                        Ok(n) => total += n * 60.0,
                        Err(_) => return 0.0,
                    }
                }
                if let Some(pos2) = s[pos + '分'.len_utf8()..].find('秒') {
                    let rest = &s[pos + '分'.len_utf8()..];
                    let num = rest[..pos2].trim();
                    if !num.is_empty() {
                        match num.parse::<f64>() {
                            Ok(n) => total += n,
                            Err(_) => return 0.0,
                        }
                    }
                    return total.round();
                }
                if s[pos + '分'.len_utf8()..].trim().is_empty() {
                    return total.round();
                }
                return 0.0;
            }
            if let Some(pos) = s.find('秒') {
                let num = s[..pos].trim();
                if let Ok(n) = num.parse::<f64>() {
                    return n.round().max(0.0);
                }
                return 0.0;
            }
            if s.contains(':') {
                let mut ok = true;
                let mut total = 0.0;
                for part in s.split(':') {
                    match part.trim().parse::<f64>() {
                        Ok(n) => total = total * 60.0 + n,
                        Err(_) => {
                            ok = false;
                            break;
                        }
                    }
                }
                if ok {
                    return total.round();
                }
            }
            0.0
        }
    }
}

/// 去括号段（`(Live)` / `（DJ版）` / `【xx】`）。
fn strip_brackets(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if matches!(c, '（' | '(' | '【' | '[') {
            if let Some(close) = (i + 1..chars.len()).find(|&j| matches!(chars[j], '）' | ')' | '】' | ']')) {
                i = close + 1;
                continue;
            }
        }
        out.push(c);
        i += 1;
    }
    out
}

fn is_ascii_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// `\b(feat|ft)\.?\s.*$`：从 feat/ft 所在位置截断。
fn strip_feat_tail(s: &str) -> &str {
    for pat in ["feat", "ft"] {
        for (i, _) in s.match_indices(pat) {
            let before_ok = s[..i].chars().next_back().map(|c| !is_ascii_word_char(c)).unwrap_or(true);
            if !before_ok {
                continue;
            }
            let mut rest = &s[i + pat.len()..];
            if let Some(r) = rest.strip_prefix('.') {
                rest = r;
            }
            if rest.chars().next().map(|c| c.is_whitespace()).unwrap_or(false) {
                return &s[..i];
            }
        }
    }
    s
}

/// 与 `online.ts::normText` 相同：去括号、去 feat、去标点空白、小写。
fn norm_text(s: &str) -> String {
    let lower = s.to_lowercase();
    let no_br = strip_brackets(&lower);
    let no_feat = strip_feat_tail(&no_br);
    const DROP: &str = "·・-—_–/\\.,'\"，。、！？:：;；|";
    no_feat
        .chars()
        .filter(|c| !c.is_whitespace() && !DROP.contains(*c))
        .collect()
}

fn bigram_score(a: &str, b: &str) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    if a == b {
        return 1.0;
    }
    let grams = |s: &str| -> HashSet<String> {
        let cs: Vec<char> = s.chars().collect();
        let mut out = HashSet::new();
        if cs.len() == 1 {
            out.insert(cs[0].to_string());
        }
        for i in 0..cs.len().saturating_sub(1) {
            let mut g = String::new();
            g.push(cs[i]);
            g.push(cs[i + 1]);
            out.insert(g);
        }
        out
    };
    let a_set = grams(a);
    let b_set = grams(b);
    let hit = a_set.iter().filter(|g| b_set.contains(*g)).count();
    hit as f64 / a_set.len().min(b_set.len()).max(1) as f64
}

fn is_instrumental(name: &str) -> bool {
    let l = name.to_lowercase();
    const NEEDLES: [&str; 6] = ["伴奏", "纯音乐", "纯享", "消音", "instrumental", "karaoke"];
    if NEEDLES.iter().any(|n| l.contains(n)) {
        return true;
    }
    if l.contains("off vocal") || l.contains("offvocal") {
        return true;
    }
    // off\s?vocal 允许 off 后面任意空白再 vocal
    if let Some(i) = l.find("off") {
        let after = l[i + 3..].trim_start();
        if after.starts_with("vocal") {
            return true;
        }
    }
    false
}

fn ascii_word_match(s: &str, pat: &str) -> bool {
    s.match_indices(pat).any(|(i, _)| {
        let before = s[..i]
            .chars()
            .next_back()
            .map(|c| !c.is_ascii_alphabetic())
            .unwrap_or(true);
        let after = s[i + pat.len()..]
            .chars()
            .next()
            .map(|c| !c.is_ascii_alphabetic())
            .unwrap_or(true);
        before && after
    })
}

fn has_dj_word(s: &str) -> bool {
    if ascii_word_match(s, "dj") {
        return true;
    }
    // JS /d\s*j(?![a-z])/：d 与 j 之间允许空白，前边界非字母
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i] == 'd' {
            let before_ok = i == 0 || !chars[i - 1].is_ascii_alphabetic();
            let mut j = i + 1;
            while j < chars.len() && chars[j].is_whitespace() {
                j += 1;
            }
            if before_ok
                && j < chars.len()
                && chars[j] == 'j'
                && chars.get(j + 1).map(|c| !c.is_ascii_alphabetic()).unwrap_or(true)
            {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn has_remix_word(s: &str) -> bool {
    if s.contains("remix") || s.contains("混音") || s.contains("改编") || s.contains("加速版")
        || s.contains("降调") || s.contains("升调") || s.contains("8d") || s.contains("环绕声")
        || s.contains("环绕")
    {
        return true;
    }
    // re\s*mix
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0usize;
    while i + 2 <= chars.len() {
        if chars[i] == 'r' && chars[i + 1] == 'e' {
            let mut j = i + 2;
            while j < chars.len() && chars[j].is_whitespace() {
                j += 1;
            }
            if j + 3 <= chars.len() && chars[j] == 'm' && chars[j + 1] == 'i' && chars[j + 2] == 'x' {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn version_tags(s: &str) -> Vec<&'static str> {
    if s.trim().is_empty() {
        return Vec::new();
    }
    let l = s.to_lowercase();
    let mut out = Vec::new();
    let mut push = |tag: &'static str, hit: bool| {
        if hit && !out.contains(&tag) {
            out.push(tag);
        }
    };
    push(
        "dj",
        has_dj_word(&l)
            || ["edm", "phonk", "club mix", "clubmix"].iter().any(|word| ascii_word_match(&l, word))
            || ["咚鼓", "弹鼓", "慢摇", "车载", "抖音", "越南鼓", "社会摇", "电音", "电摇", "电子版", "舞曲版", "蹦迪", "重低音"]
                .iter()
                .any(|n| l.contains(n)),
    );
    push("remix", has_remix_word(&l));
    push(
        "acoustic",
        ascii_word_match(&l, "acoustic")
            || ["不插电", "钢琴版", "吉他版", "纯人声", "清唱"].iter().any(|n| l.contains(n)),
    );
    push(
        "instrumental",
        ["伴奏", "纯音乐", "纯享", "消音", "instrumental", "karaoke", "off vocal", "offvocal"]
            .iter()
            .any(|n| l.contains(n)),
    );
    push(
        "live",
        ascii_word_match(&l, "live") || ["现场", "演唱会"].iter().any(|n| l.contains(n)),
    );
    out
}

/// 与 `titleMatch.ts::versionMismatch` 相同。
fn dance_mix(tags: &[&str]) -> bool {
    tags.contains(&"dj") || tags.contains(&"remix")
}

pub(crate) fn unexpected_dance_mix(title: &str, artist: &str, want: &str, singers: &str) -> bool {
    !want.trim().is_empty() && !singers.trim().is_empty()
        && dance_mix(&version_tags(artist)) && !dance_mix(&version_tags(title))
        && !dance_mix(&version_tags(want)) && !dance_mix(&version_tags(singers))
}

pub(crate) fn version_mismatch(a: &str, b: &str) -> bool {
    if a.trim().is_empty() || b.trim().is_empty() {
        return false;
    }
    let ta = version_tags(a);
    let tb = version_tags(b);
    if ta.is_empty() && tb.is_empty() {
        return false;
    }
    if !ta.is_empty() && !tb.is_empty() {
        return dance_mix(&ta) != dance_mix(&tb) || !ta.iter().any(|x| tb.contains(x));
    }
    let hard = ["dj", "remix", "instrumental", "live"];
    let one = if !ta.is_empty() { ta } else { tb };
    one.iter().any(|x| hard.contains(x))
}

fn score_match(target: &Target, cand_name: &str, cand_singers: &[String], cand_interval: f64) -> f64 {
    let tn = norm_text(&target.name);
    let cn = norm_text(cand_name);
    let title = bigram_score(&tn, &cn);
    let mut s = title * 60.0;
    if !tn.is_empty() && tn == cn {
        s += 15.0;
    }
    let t_arts: Vec<String> = target.singers.iter().map(|x| norm_text(x)).filter(|x| !x.is_empty()).collect();
    let c_arts: Vec<String> = cand_singers.iter().map(|x| norm_text(x)).filter(|x| !x.is_empty()).collect();
    let artist_hit = t_arts
        .iter()
        .any(|a| c_arts.iter().any(|b| a == b || b.contains(a.as_str()) || a.contains(b.as_str())));
    let both_have_artist = !t_arts.is_empty() && !c_arts.is_empty();
    if artist_hit {
        s += 28.0;
    } else if both_have_artist {
        s -= 40.0;
    }
    if target.interval > 0.0 && cand_interval > 0.0 {
        let d = (cand_interval - target.interval).abs();
        if d <= 3.0 {
            s += 15.0;
        } else if d <= 8.0 {
            s += 6.0;
        } else if d > 30.0 {
            s -= 22.0;
        }
    }
    if is_instrumental(cand_name) {
        s -= 45.0;
    }
    if version_mismatch(cand_name, &target.name)
        || unexpected_dance_mix(cand_name, &cand_singers.join(" / "), &target.name, &target.singers.join(" / "))
    {
        s -= 70.0;
    }
    s
}

/* ------------------------------------------------------------------ */
/* 四平台搜索                                                            */
/* ------------------------------------------------------------------ */

fn json_headers(referer: Option<&str>) -> HashMap<String, String> {
    let mut h = HashMap::new();
    h.insert(
        "User-Agent".to_string(),
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36".to_string(),
    );
    h.insert("Accept".to_string(), "application/json, text/plain, */*".to_string());
    if let Some(r) = referer {
        h.insert("Referer".to_string(), r.to_string());
    }
    h
}

fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(*b, b'-' | b'_' | b'.' | b'~') {
            out.push(*b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn request_json(
    method: &str,
    url: &str,
    headers: &HashMap<String, String>,
    body: Option<&str>,
    timeout_ms: u64,
) -> Result<Value, String> {
    let resp = crate::net::request(method, url, headers, body, None, false, timeout_ms)?;
    if !(200..300).contains(&resp.status) {
        return Err(format!("HTTP {}", resp.status));
    }
    serde_json::from_str::<Value>(&resp.body).map_err(|e| format!("响应不是 JSON：{e}"))
}

fn split_singers(s: &str, seps: &[char]) -> Vec<String> {
    s.split(|c| seps.contains(&c))
        .map(|x| x.trim().to_string())
        .filter(|x| !x.is_empty())
        .collect()
}

fn normalize_vkeys_song(s: &Value) -> Option<(String, Vec<String>, f64, Value)> {
    let o = s.as_object()?;
    let mid = get_text(o, &["mid", "songmid"]);
    if mid.is_empty() {
        return None;
    }
    let id = {
        let t = get_text(o, &["id", "songid"]);
        if t.is_empty() { mid.clone() } else { t }
    };
    let name = get_text(o, &["song", "name", "title"]);
    if name.is_empty() {
        return None;
    }
    let mut singers: Vec<String> = Vec::new();
    if let Some(Value::Array(arr)) = o.get("singer_list") {
        for a in arr {
            let n = a
                .as_object()
                .and_then(|x| x.get("name"))
                .map(|v| value_text(Some(v)))
                .unwrap_or_else(|| value_text(Some(a)));
            if !n.is_empty() {
                singers.push(n);
            }
        }
    }
    if singers.is_empty() {
        let raw = get_text(o, &["singer"]);
        singers = split_singers(&raw, &['、', '/', '&', '＆', ',', '，']);
    }
    let singer_text = {
        let t = get_text(o, &["singer"]);
        if t.is_empty() { singers.join("/") } else { t }
    };
    let album = get_text(o, &["album", "albumname"]);
    let cover = get_text(o, &["cover"]);
    let mut album_mid = String::new();
    if let Some(i) = cover.find("M000") {
        let rest = &cover[i + 4..];
        if let Some(j) = rest.find(".jpg") {
            let cand = &rest[..j];
            if !cand.is_empty() && cand.chars().all(|c| c.is_ascii_alphanumeric()) {
                album_mid = cand.to_string();
            }
        }
    }
    let interval = parse_cn_duration(o.get("interval"));
    let mut raw = o.clone();
    raw.insert("mid".into(), Value::String(mid.clone()));
    raw.insert("songmid".into(), Value::String(mid.clone()));
    let str_media = {
        let t = get_text(o, &["strMediaMid", "strmediamid", "media_mid", "mediaMid"]);
        if t.is_empty() { mid.clone() } else { t }
    };
    raw.insert("strMediaMid".into(), Value::String(str_media.clone()));
    raw.insert("strmediamid".into(), Value::String(str_media.clone()));
    raw.insert("media_mid".into(), Value::String(str_media.clone()));
    raw.insert("mediaMid".into(), Value::String(str_media));
    raw.insert("id".into(), Value::String(id.clone()));
    raw.insert("songId".into(), Value::String(id));
    raw.insert("name".into(), Value::String(name.clone()));
    raw.insert("title".into(), Value::String(name.clone()));
    raw.insert("singer".into(), Value::String(singer_text.clone()));
    raw.insert("artist".into(), Value::String(singer_text));
    raw.insert("albumName".into(), Value::String(album.clone()));
    raw.insert("albumname".into(), Value::String(album));
    if !album_mid.is_empty() {
        raw.insert("albummid".into(), Value::String(album_mid));
    }
    raw.insert("interval".into(), serde_json::json!(interval));
    Some((name, singers, interval, Value::Object(raw)))
}

fn search_tx(keyword: &str, timeout_ms: u64) -> Result<Vec<(String, Vec<String>, f64, Value)>, String> {
    let url = format!(
        "https://api.vkeys.cn/v2/music/tencent?word={}&page=1&num=8",
        url_encode(keyword)
    );
    let h = json_headers(None);
    let j = request_json("GET", &url, &h, None, timeout_ms)?;
    if j.get("code").and_then(|x| x.as_i64()) != Some(200) {
        return Err(format!("QQ 备用搜索失败（code {}）", j.get("code").map(|x| x.to_string()).unwrap_or_else(|| "?".into())));
    }
    let arr = j.get("data").and_then(|x| x.as_array()).cloned().unwrap_or_default();
    let mut out = Vec::new();
    for it in arr {
        if let Some(x) = normalize_vkeys_song(&it) {
            out.push(x);
        }
    }
    Ok(out)
}

fn search_wy(keyword: &str, timeout_ms: u64) -> Result<Vec<(String, Vec<String>, f64, Value)>, String> {
    let url = "https://music.163.com/api/cloudsearch/pc";
    let mut h = json_headers(Some("https://music.163.com/"));
    h.insert("Cookie".into(), "appver=8.9.70; os=pc;".into());
    h.insert("Content-Type".into(), "application/x-www-form-urlencoded".into());
    let body = format!("s={}&type=1&limit=8&offset=0", url_encode(keyword));
    let j = request_json("POST", url, &h, Some(&body), timeout_ms)?;
    let songs = j
        .get("result")
        .and_then(|r| r.get("songs"))
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::new();
    for s in songs {
        let Some(o) = s.as_object() else { continue };
        let id = get_text(o, &["id"]);
        if id.is_empty() {
            continue;
        }
        let name = get_text(o, &["name"]);
        if name.is_empty() {
            continue;
        }
        let mut singers = Vec::new();
        for key in ["ar", "artists"] {
            if let Some(Value::Array(arr)) = o.get(key) {
                for a in arr {
                    let n = a
                        .as_object()
                        .and_then(|x| x.get("name"))
                        .map(|v| value_text(Some(v)))
                        .unwrap_or_default();
                    if !n.is_empty() {
                        singers.push(n);
                    }
                }
                if !singers.is_empty() {
                    break;
                }
            }
        }
        let interval = if o.get("dt").is_some() {
            to_seconds(o.get("dt"))
        } else {
            to_seconds(o.get("duration"))
        };
        let mut raw = o.clone();
        raw.insert("songmid".into(), Value::String(id.clone()));
        raw.insert("songId".into(), Value::String(id));
        out.push((name, singers, interval, Value::Object(raw)));
    }
    Ok(out)
}

fn is_md5_hex(s: &str) -> bool {
    s.len() == 32 && s.chars().all(|c| c.is_ascii_hexdigit())
}

fn kg_types_of(pairs: &[(&str, String)]) -> Option<Value> {
    let mut m = Map::new();
    for (q, h) in pairs {
        if is_md5_hex(h) {
            let mut t = Map::new();
            t.insert("hash".into(), Value::String(h.clone()));
            m.insert((*q).to_string(), Value::Object(t));
        }
    }
    if m.is_empty() {
        None
    } else {
        Some(Value::Object(m))
    }
}

fn search_kg(keyword: &str, timeout_ms: u64) -> Result<Vec<(String, Vec<String>, f64, Value)>, String> {
    let url = format!(
        "https://songsearch.kugou.com/song_search_v2?keyword={}&page=1&pagesize=8&platform=WebFilter&userid=0&clientver=2000&iscorrection=1&privilege_filter=0&filter=10&appid=1014&token=",
        url_encode(keyword)
    );
    let h = json_headers(Some("https://www.kugou.com/"));
    let j = request_json("GET", &url, &h, None, timeout_ms)?;
    let lists = j
        .get("data")
        .and_then(|d| d.get("lists"))
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::new();
    for s in lists {
        let Some(o) = s.as_object() else { continue };
        let file_hash = get_text_raw(o, &["FileHash"]);
        let hq_hash = get_text_raw(o, &["HQFileHash"]);
        let hash = if !file_hash.is_empty() { file_hash.clone() } else { hq_hash.clone() };
        if hash.is_empty() {
            continue;
        }
        let name = get_text(o, &["SongName"]);
        if name.is_empty() {
            continue;
        }
        let singers = split_singers(&get_text(o, &["SingerName"]), &['&', '、']);
        let interval = to_seconds(o.get("Duration"));
        let sq_hash = get_text_raw(o, &["SQFileHash"]);
        let super_hash = get_text_raw(o, &["SuperFileHash"]);
        let types = kg_types_of(&[
            ("128k", file_hash),
            ("320k", hq_hash),
            ("flac", sq_hash),
            ("flac24bit", super_hash),
        ]);
        let mut raw = o.clone();
        raw.insert("hash".into(), Value::String(hash.clone()));
        raw.insert("songmid".into(), Value::String(hash.clone()));
        raw.insert("songId".into(), Value::String(hash));
        if let Some(t) = types {
            raw.insert("_types".into(), t);
        }
        out.push((name, singers, interval, Value::Object(raw)));
    }
    Ok(out)
}

/// 酷我 `r.s` 返回的是 JS 字面量（裸 key / 单引号 / 伪 key），按 `http.ts::lenientJson` 转成 JSON。
fn quote_loose_json(src: &str) -> String {
    let chars: Vec<char> = src.chars().collect();
    let n = chars.len();
    let mut out = String::with_capacity(src.len() + 64);
    let mut i = 0usize;
    let mut expect_key = false;
    while i < n {
        let c = chars[i];
        if c == '"' || c == '\'' {
            let quote = c;
            let mut j = i + 1;
            let mut buf = String::new();
            while j < n && chars[j] != quote {
                if chars[j] == '\\' {
                    if j + 1 < n {
                        let esc = chars[j + 1];
                        /*
                         * JS 字面量里 `\'` 合法，但 JSON 不允许 `\'` 这种转义；
                         * 单引号字符串里套的 `"` 也统一走 `\"`。
                         */
                        match esc {
                            '\'' => buf.push('\''),
                            '"' => {
                                buf.push('\\');
                                buf.push('"');
                            }
                            _ => {
                                buf.push('\\');
                                buf.push(esc);
                            }
                        }
                        j += 2;
                        continue;
                    }
                    j += 1;
                    continue;
                }
                if chars[j] == '"' {
                    buf.push('\\');
                }
                buf.push(chars[j]);
                j += 1;
            }
            out.push('"');
            out.push_str(&buf);
            out.push('"');
            expect_key = false;
            i = j + 1;
            continue;
        }
        if c == '{' || c == ',' {
            out.push(c);
            expect_key = true;
            i += 1;
            continue;
        }
        if c == '[' || c == ']' || c == '}' || c == ':' {
            out.push(c);
            expect_key = false;
            i += 1;
            continue;
        }
        if expect_key && (c.is_ascii_alphabetic() || c == '_' || c == '$') {
            let mut k = i;
            let mut ident = String::new();
            while k < n
                && (chars[k].is_ascii_alphanumeric() || chars[k] == '_' || chars[k] == '$')
                && ident.len() < 64
            {
                ident.push(chars[k]);
                k += 1;
            }
            out.push('"');
            out.push_str(&ident);
            out.push('"');
            i = k;
            expect_key = false;
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

fn search_kw(keyword: &str, timeout_ms: u64) -> Result<Vec<(String, Vec<String>, f64, Value)>, String> {
    let url = format!(
        "http://search.kuwo.cn/r.s?all={}&ft=music&itemset=web_2013&client=kt&pn=0&rn=8&rformat=json&encoding=utf8",
        url_encode(keyword)
    );
    let h = json_headers(Some("http://www.kuwo.cn/"));
    let resp = crate::net::request("GET", &url, &h, None, None, false, timeout_ms)?;
    if !(200..300).contains(&resp.status) {
        return Err(format!("HTTP {}", resp.status));
    }
    let text = resp.body.trim();
    let j = match serde_json::from_str::<Value>(text) {
        Ok(v) => v,
        Err(_) => {
            let fixed = quote_loose_json(text);
            serde_json::from_str::<Value>(&fixed).map_err(|e| format!("酷我搜索响应解析失败：{e}"))?
        }
    };
    let list = j
        .get("abslist")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::new();
    for s in list {
        let Some(o) = s.as_object() else { continue };
        let rid = {
            let t = get_text_raw(o, &["MUSICRID", "DC_TARGETID"]);
            t.strip_prefix("MUSIC_").unwrap_or(&t).to_string()
        };
        if rid.is_empty() {
            continue;
        }
        let name = get_text(o, &["SONGNAME", "NAME"]);
        if name.is_empty() {
            continue;
        }
        let singer_text = get_text(o, &["ARTIST", "AARTIST"]);
        let singers = split_singers(&singer_text, &['\\', '&', '、']);
        let interval = to_seconds(o.get("DURATION"));
        let mut raw = o.clone();
        raw.insert("songmid".into(), Value::String(rid.clone()));
        raw.insert("songId".into(), Value::String(rid.clone()));
        raw.insert("rid".into(), Value::String(rid));
        out.push((name, singers, interval, Value::Object(raw)));
    }
    Ok(out)
}

fn search_once(
    platform: &str,
    keyword: &str,
    target: &Target,
    timeout_ms: u64,
) -> Result<Option<SearchHit>, String> {
    let list = match platform {
        "kg" => search_kg(keyword, timeout_ms)?,
        "kw" => search_kw(keyword, timeout_ms)?,
        "wy" => search_wy(keyword, timeout_ms)?,
        "tx" => search_tx(keyword, timeout_ms)?,
        _ => return Ok(None),
    };
    let mut best: Option<SearchHit> = None;
    let mut best_score = 0.0f64;
    for (name, singers, interval, raw) in list {
        let sc = score_match(target, &name, &singers, interval);
        if sc > best_score {
            best_score = sc;
            let plat = FALLBACK_ORDER.iter().find(|p| **p == platform).copied().unwrap_or("tx");
            best = Some(SearchHit {
                platform: plat,
                name,
                interval,
                raw,
                score: sc,
            });
        }
    }
    if best.is_some() && best_score >= MATCH_MIN {
        Ok(best)
    } else {
        Ok(None)
    }
}

/// 一家平台：先原文关键词，搜不到（或没一条过线）再退到去括号核心歌名。
fn search_platform(
    platform: &str,
    keywords: &[String],
    target: &Target,
    timeout_ms: u64,
) -> Result<Option<SearchHit>, String> {
    for kw in keywords {
        match search_once(platform, kw, target, timeout_ms) {
            Ok(Some(hit)) => return Ok(Some(hit)),
            Ok(None) => {}
            /* 网络层失败：不再试下一个关键词（换下一个平台/直接报错） */
            Err(e) => return Err(e),
        }
    }
    Ok(None)
}

fn short_err(e: &str) -> String {
    let chars: Vec<char> = e.chars().collect();
    if chars.len() > 22 {
        let mut s: String = chars[..22].iter().collect();
        s.push('…');
        s
    } else {
        e.to_string()
    }
}

/// 跨平台找同一首歌并交给音源脚本取链。
///
/// `budget_ms` 是「搜索完之后、依次试最多 3 个候选取链」的总预算；单候选另封顶 5 秒。
/// `deny` 沿用当前曲已探活判死的直链（换平台后地址不同，但同一条地址不该再要）。
#[allow(clippy::too_many_arguments)]
pub fn resolve(
    host: &crate::srchost::ScriptHost,
    scripts: &[crate::srchost::ChainSource],
    cookies: &HashMap<String, String>,
    own_platform: &str,
    title: &str,
    artist: &str,
    duration: f64,
    quality: &str,
    budget_ms: u64,
    deny: &[String],
    probe: impl FnMut(&str) -> Result<f64, String>,
) -> Result<ResolvedAlt, String> {
    if scripts.is_empty() {
        return Err("没有可用音源脚本".into());
    }
    let name = title.trim().to_string();
    if name.is_empty() {
        return Err("缺少歌名，无法跨平台搜索".into());
    }
    let singers = split_singers(artist, &['/', '、', '&', '＆', ',', '，']);
    let target = Target {
        name: name.clone(),
        singers,
        interval: duration,
    };
    let first_singer = target.singers.first().cloned().unwrap_or_default();
    let head = format!("{name} {first_singer}").trim().to_string();
    let bare = strip_brackets(&name).trim().to_string();
    let mut keywords = vec![head];
    if !bare.is_empty() && bare != name {
        let k2 = format!("{bare} {first_singer}").trim().to_string();
        if k2 != keywords[0] {
            keywords.push(k2);
        }
    }

    let platforms: Vec<&'static str> = FALLBACK_ORDER
        .iter()
        .copied()
        .filter(|p| *p != own_platform)
        .collect();
    if platforms.is_empty() {
        return Err("没有可兜底的平台".into());
    }

    let search_t0 = Instant::now();
    let results: Vec<(&'static str, Result<Option<SearchHit>, String>)> = std::thread::scope(|scope| {
        let mut handles = Vec::new();
        for p in &platforms {
            let p = *p;
            let kws = &keywords;
            let tgt = &target;
            handles.push((
                p,
                scope.spawn(move || search_platform(p, kws, tgt, SEARCH_TIMEOUT_MS)),
            ));
        }
        handles
            .into_iter()
            .map(|(p, h)| {
                let r = h.join().unwrap_or_else(|_| Err("搜索线程异常".to_string()));
                (p, r)
            })
            .collect()
    });

    let mut hits: Vec<SearchHit> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    for (p, r) in results {
        match r {
            Ok(Some(hit)) => hits.push(hit),
            Ok(None) => errors.push(format!("{}没有同名版本", platform_name(p))),
            Err(e) => errors.push(format!("{}{}", platform_name(p), short_err(&e))),
        }
    }
    /* 分数从高到低；同分保持 FALLBACK_ORDER 顺序（sort_by 稳定） */
    hits.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    let search_ms = search_t0.elapsed().as_millis();
    if hits.is_empty() {
        let merged: Vec<String> = {
            let mut seen = HashSet::new();
            errors.into_iter().filter(|e| seen.insert(e.clone())).collect()
        };
        return Err(format!(
            "跨平台搜索未命中（{}ms：{}）",
            search_ms,
            if merged.is_empty() { "无结果".to_string() } else { merged.join("；") }
        ));
    }

    resolve_hits(hits, duration, budget_ms, deny, |hit, left, excluded| {
        host.resolve_excluding(scripts, hit.platform, quality, &hit.raw, cookies, left, excluded)
    }, probe)
}

fn resolve_hits(
    hits: Vec<SearchHit>,
    duration: f64,
    budget_ms: u64,
    deny: &[String],
    mut fetch: impl FnMut(&SearchHit, u64, &[String]) -> Result<String, String>,
    mut probe: impl FnMut(&str) -> Result<f64, String>,
) -> Result<ResolvedAlt, String> {
    let mut excluded = deny.to_vec();
    let t0 = Instant::now();
    let mut resolve_errors: Vec<String> = Vec::new();
    for hit in hits.into_iter().take(MAX_ALT_TRIES) {
        let elapsed = t0.elapsed().as_millis() as u64;
        if elapsed >= budget_ms {
            break;
        }
        let left = (budget_ms - elapsed).min(ALT_RESOLVE_BUDGET_MS);
        if left < 1_500 { break; }
        crate::player::log(&format!(
            "跨平台兜底：命中 {}（{}分，{}s） -> 取链",
            hit.platform,
            hit.score.round() as i64,
            hit.interval.round() as i64
        ));
        match fetch(&hit, left, &excluded) {
            Ok(url) if !url.is_empty() && !excluded.contains(&url) => {
                let secs = match probe(&url) {
                    Ok(d) if d > 0.0 => d,
                    Ok(_) if hit.interval > 0.0 => hit.interval,
                    Ok(_) => duration,
                    Err(e) => {
                        excluded.push(url);
                        resolve_errors.push(format!("{}探活失败：{}", platform_name(hit.platform), short_err(&e)));
                        continue;
                    }
                };
                return Ok(ResolvedAlt {
                    url,
                    platform: hit.platform,
                    title: hit.name,
                    duration: secs,
                });
            }
            Ok(_) => resolve_errors.push(format!("{}返回空地址或重复地址", platform_name(hit.platform))),
            Err(e) => resolve_errors.push(format!("{}{}", platform_name(hit.platform), short_err(&e))),
        }
    }
    Err(format!(
        "跨平台取链失败（{}）",
        if resolve_errors.is_empty() {
            "没有候选".to_string()
        } else {
            resolve_errors.join("；")
        }
    ))
}

/* ------------------------------------------------------------------ */
/* 单测                                                                 */
/* ------------------------------------------------------------------ */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bad_audio_does_not_hide_a_playable_alternative() {
        let hits = ["kw", "wy", "tx"].map(|platform| SearchHit {
            platform, name: String::new(), interval: 180.0, raw: Value::Null, score: 90.0,
        });
        let mut checked = Vec::new();
        let result = resolve_hits(
            hits.into(), 180.0, 9_000, &["original".into()],
            |hit, _, excluded| {
                assert_eq!(excluded[0], "original");
                if hit.platform != "kw" { assert_eq!(excluded[1], "html"); }
                Ok(if hit.platform == "tx" { "full" } else { "html" }.into())
            },
            |url| {
                checked.push(url.to_owned());
                if url == "html" { Err("不是音频".into()) } else { Ok(181.0) }
            },
        ).unwrap();
        assert_eq!(checked, ["html", "full"]);
        assert_eq!(result.platform, "tx");
        assert_eq!(result.duration, 181.0);
    }

    fn target(name: &str, singers: &[&str], interval: f64) -> Target {
        Target {
            name: name.to_string(),
            singers: singers.iter().map(|s| s.to_string()).collect(),
            interval,
        }
    }

    #[test]
    fn exact_match_scores_high() {
        let t = target("孤城", &["张磊"], 240.0);
        let s = score_match(&t, "孤城", &["张磊".to_string()], 242.0);
        assert!(s >= 110.0, "精确同名同歌手应高分，实际 {s}");
        let rough = target("孤城", &["张磊"], 240.0);
        let bad = score_match(&rough, "孤城", &["李四".to_string()], 242.0);
        assert!(bad < MATCH_MIN, "歌手不对应被拒，实际 {bad}");
    }

    #[test]
    fn version_and_instrumental_are_rejected() {
        let t = target("寂寞才说爱", &["刘可"], 250.0);
        let dj = score_match(&t, "寂寞才说爱 (DJ版)", &["刘可".to_string()], 252.0);
        assert!(dj < MATCH_MIN, "DJ 版必须低于门槛，实际 {dj}");
        let inst = score_match(&t, "寂寞才说爱 (伴奏)", &["刘可".to_string()], 250.0);
        assert!(inst < MATCH_MIN, "伴奏必须低于门槛，实际 {inst}");
        let live = score_match(&t, "寂寞才说爱 (Live)", &["刘可".to_string()], 250.0);
        assert!(live < MATCH_MIN, "原版不应匹配 Live，实际 {live}");
        // 期望就是 Live 时，Live 候选允许通过
        let t_live = target("寂寞才说爱 (Live)", &["刘可"], 250.0);
        let live_ok = score_match(&t_live, "寂寞才说爱 (Live)", &["刘可".to_string()], 250.0);
        assert!(live_ok >= MATCH_MIN, "Live 对 Live 应通过，实际 {live_ok}");
    }

    #[test]
    fn duration_guard_rejects_far_off_song() {
        let t = target("花海", &["周杰伦"], 240.0);
        let good = score_match(&t, "花海", &["周杰伦".to_string()], 241.0);
        let far = score_match(&t, "花海", &["周杰伦".to_string()], 400.0);
        assert!(good >= MATCH_MIN);
        assert!(good - far >= 30.0, "时长差太远要重罚：{good} vs {far}");
    }

    #[test]
    fn norm_text_and_bare_title_match_frontend() {
        assert_eq!(norm_text("寂寞才说爱 (Live)"), "寂寞才说爱");
        assert_eq!(norm_text("花海 - 周杰伦"), "花海周杰伦");
        assert_eq!(norm_text("hello feat. someone"), "hello");
        assert_eq!(strip_brackets("孤城 (校园版)").trim(), "孤城");
        assert_eq!(parse_cn_duration(Some(&serde_json::json!("4分29秒"))), 269.0);
        assert_eq!(parse_cn_duration(Some(&serde_json::json!("4:29"))), 269.0);
    }

    #[test]
    fn loose_json_parses_kuwo_literal() {
        let src = "{'abslist':[{'SONGNAME':'孤城','ARTIST':'张磊','DURATION':'240','MUSICRID':'MUSIC_123'}],'TOTAL':'1'}";
        let fixed = quote_loose_json(src);
        let v: Value = serde_json::from_str(&fixed).expect("应能解析");
        assert_eq!(v["abslist"][0]["SONGNAME"], "孤城");
    }

    #[test]
    fn loose_json_handles_escaped_quotes_and_apostrophes() {
        let src = "{'abslist':[{'SONGNAME':'Don\\'t Cry','ALBUM':'He said \\'hi\\'','ARTIST':'Guns N\\' Roses'}]}";
        let fixed = quote_loose_json(src);
        let v: Value = serde_json::from_str(&fixed).expect("转义单引号后应是合法 JSON");
        assert_eq!(v["abslist"][0]["SONGNAME"], "Don't Cry");
        assert_eq!(v["abslist"][0]["ALBUM"], "He said 'hi'");
        assert_eq!(v["abslist"][0]["ARTIST"], "Guns N' Roses");
    }

    #[test]
    fn vkeys_song_normalizes_qq_raw() {
        let v = serde_json::json!({
            "id": 123, "mid": "001ABC", "song": "孤城", "singer": "张磊",
            "interval": "4分29秒",
            "cover": "https://y.gtimg.cn/music/photo_new/T002R300x300M000003XYZ.jpg"
        });
        let (name, singers, interval, raw) = normalize_vkeys_song(&v).expect("应能归一化");
        assert_eq!(name, "孤城");
        assert_eq!(singers, vec!["张磊".to_string()]);
        assert_eq!(interval, 269.0);
        assert_eq!(raw["songmid"], "001ABC");
        assert_eq!(raw["mid"], "001ABC");
        assert_eq!(raw["albummid"], "003XYZ");
        assert_eq!(raw["id"], "123");
        assert_eq!(raw["name"], "孤城");
    }
}
