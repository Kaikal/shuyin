//! 音源脚本宿主（原生）：内嵌 QuickJS 跑洛雪音源脚本。
//!
//! ## 为什么要搬进原生
//!
//! 播放地址只能由「音源脚本」给出（`@shuyin/lx-provider` 的平台层只负责搜索、
//! 歌词、评论，不出链）。这些脚本原先跑在 WebView 的 Worker 里，而 iOS 切后台后
//! WebView 的 JS 会被系统冻住：曲终时拿不到下一首的地址，用户听到的就是
//! 「放完这首就停」。脚本在原生进程里跑，后台接歌就不再依赖 WebView 是否活着。
//!
//! ## 宿主契约（必须与前端 `lxWorkerBoot.ts` 逐条对齐）
//!
//!   · `lx.on('request', fn)`          注册取链处理器
//!   · `lx.send('inited', { sources })` 声明支持哪些平台的哪些音质
//!   · `lx.request(url, opts, cb)`     出网
//!   · 处理器入参：`{ source, action: 'musicUrl', info: { type: 音质, musicInfo } }`
//!
//! 与 Worker 版的两处刻意差异：
//!   1. **HTTP 是同步的**：宿主线程用 ureq 阻塞请求，回来直接调 cb。脚本里
//!      `new Promise(r => lx.request(u, o, r))` 的写法照样成立。
//!   2. **补齐 QuickJS 没有的 Web API**：btoa/atob、TextEncoder/TextDecoder、
//!      crypto.getRandomValues、URL/URLSearchParams、定时器。音源脚本大量用它们，
//!      不补的话一加载就抛 `atob is not defined`。
//!
//! ## 线程模型
//!
//! `Context` / `Runtime` 都不是 `Send`，宿主独占一个线程，外部只拿 `Sender`。
//! 取链是「发命令 → 等回复」的阻塞调用，调用方自己控超时。

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::mpsc::{channel, Sender};
use std::time::{Duration, Instant};

use rquickjs::{Context, Ctx, Function, Runtime};

/// 音质从低到高（与前端 `QUALITY_ORDER` 一致）
const QUALITY_ORDER: [&str; 9] = [
    "128k", "192k", "320k", "flac", "flac24bit", "hires", "atmos", "atmos_plus", "master",
];

/* ------------------------------------------------------------------ */
/* 对外模型                                                             */
/* ------------------------------------------------------------------ */

/// 前端递过来的「接下来要放的歌」及取链所需原料。
///
/// 和 `next_prefetch` 的区别：那份是**已经取好的直链**，这份是**原料**
/// （平台 + 原始对象 + 音质）。原生只在直链表空了、JS 又被冻住时才动它。
#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChainItem {
    pub index: usize,
    /// 曲目 id。原生不取链也能用它去缓存目录里找现成的文件（离线后台）。
    #[serde(default)]
    pub id: String,
    /// 平台：wy / tx / kg / kw
    pub platform: String,
    /// 期望音质（实际按脚本声明的档位逐级往下退）
    #[serde(default)]
    pub quality: String,
    /// 洛雪 `musicInfo`：平台原始对象（各家脚本认的字段不同，必须原样带过来）。
    ///
    /// 存的是**原始 JSON 文本**而不是 `Value` 树：整张歌单几千首会一直躺在
    /// 内存里，展开成树要十几 MB，iOS 后台就会因为内存被系统杀掉——那比
    /// 「放完就停」更糟。取链时只解析当前这一首（几百字节，忽略不计）。
    #[serde(default)]
    pub raw: Option<String>,
    #[serde(default)]
    pub duration: f64,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub album: String,
    #[serde(default)]
    pub cover: String,
    /// 本地文件 / 整曲缓存命中时的路径：有它就不用取链
    #[serde(default)]
    pub path: Option<String>,
    /// 这首收没收藏（前端递的）。
    ///
    /// 原生自己接歌时推系统卡要填这个（锁屏那颗 ♡ 是原生写的）：没有它，
    /// 用户收藏过的歌在锁屏上会被画成空心（2026-12-05 实报）。
    #[serde(default)]
    pub fav: bool,
}

/// 一个可用音源：名字 + **脚本体**。
///
/// 为什么递正文而不是路径：音源自 v0.4.5 起就不是「一个音源一个 .js 文件」了，
/// 全塞在 `sources.json` 清单里、code 直接内嵌。清单地址是个合成串
/// （`…/sources.json#名字`），拿它去 `read_to_string` 必然 ENOENT。
/// 2026-11-24 用户日志里的 `relay 失败 … 读不到脚本: No such file or directory`
/// 就是这条：原生手里有整张歌单，却连一个音源都起不来，曲终只能停住。
#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChainSource {
    /// 清单里的名字。只用于日志与缓存键，不参与取链逻辑。
    #[serde(default)]
    pub name: String,
    /// 洛雪 lx 脚本源码。
    #[serde(default)]
    pub code: String,
}

impl ChainSource {
    fn label(&self) -> String {
        if self.name.is_empty() {
            "未命名音源".to_string()
        } else {
            self.name.clone()
        }
    }

    /// 缓存键：名字 + 正文指纹。
    ///
    /// 不能只用名字——用户重新导入同一个名字的音源（更新版本）时正文变了，
    /// 按名字命中就会拿旧脚本取链，表现为「换了新音源还是老样子」。
    fn key(&self) -> String {
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        for b in self.code.as_bytes() {
            h ^= *b as u64;
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
        format!("{}#{h:x}", self.name)
    }
}

/// 前端一次递过来的整份「原生取链上下文」。
#[derive(Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChainPayload {
    /// 已启用的音源脚本（正文随包递来），顺序 = 取链优先级
    #[serde(default)]
    pub scripts: Vec<ChainSource>,

    /// 平台 → 登录 cookie 整串
    #[serde(default)]
    pub cookies: HashMap<String, String>,
    #[serde(default)]
    pub items: Vec<ChainItem>,
    /// 窗口是否首尾相接（队列本身是循环的）。
    ///
    /// 三个播放模式（列表循环 / 单曲循环 / 随机）在 `advance` 里**都会回绕**，
    /// 所以前端递过来的是「从当前这首开始的一个完整周期」。原生走到最后一项
    /// 必须回到第一项继续——不回绕的话后台就只能撑一个周期（60 首或一个歌单
    /// 就停，2026-11-24 用户反馈「四小时还是会停」的根因）。
    #[serde(default, rename = "loop")]
    pub looping: bool,
}

/* ------------------------------------------------------------------ */
/* 音源健康度（熔断）                                                    */
/* ------------------------------------------------------------------ */

/// 音源连续失败到一定次数就先歇一会儿，别每首歌都白等它十几秒。
///
/// 2026-12-08 的日志（8 小时）：星海音乐源 **0 成功 / 164 失败**、星澜聚合
/// 1 / 126，两个源每次都把预算耗完才回来（中位 18 秒）；真正能出链的只有杰翔
/// （78%）和轻量（44%）。用户感觉「切歌要转很久」，很大一部分是在等这两个
/// 已经死掉的源——它们既不返回地址、也不快速失败。
///
/// 只统计**网络层**失败（超时 / DNS / 连不上）。「返回空地址」是这首没货，
/// 换首歌它可能就有了，拿它熔断会误伤冷门歌。成功一次立刻复活。
mod health {
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default, Clone, Copy)]
    struct St {
        /// 连续网络失败次数
        fails: u32,
        /// 冷却到这个时刻（Unix 毫秒，0 = 没在冷却）
        cool_until: u64,
        /// 被熔断过几次（决定冷却时长）
        trips: u32,
    }

    static TBL: Mutex<Option<HashMap<String, St>>> = Mutex::new(None);
    /// 上一次「全量放出来」的时刻（Unix 毫秒，0 = 还没放过）
    static LAST_RESET_AT: std::sync::atomic::AtomicU64 =
        std::sync::atomic::AtomicU64::new(0);

    /// 连续失败几次就熔断
    const FAILS_TO_TRIP: u32 = 3;
    /// 第一次熔断冷静 5 分钟
    const COOL_BASE_MS: u64 = 5 * 60_000;
    /// 最长冷静 10 分钟。
    ///
    /// 原来是半小时。2026-12-11 的日志里三个源一起冷到 1799 秒，而家里 WiFi
    /// 抽风往往一两分钟就过去了——冷半小时的代价是「明明网回来了，还是连着
    /// 几首放不出来」。真挂了的源靠「活着的全失败就清冷却再试一轮」兜底，
    /// 不需要用半小时来保护。
    const COOL_MAX_MS: u64 = 10 * 60_000;

    fn with<R>(f: impl FnOnce(&mut HashMap<String, St>) -> R) -> R {
        let mut g = TBL.lock().unwrap_or_else(|e| e.into_inner());
        f(g.get_or_insert_with(HashMap::new))
    }

    pub fn cooling(key: &str, now: u64) -> bool {
        with(|m| m.get(key).map(|s| s.cool_until > now).unwrap_or(false))
    }

    /// 冷却还剩多少毫秒（没在冷却就是 0）。只给日志用。
    pub fn cool_left(key: &str, now: u64) -> u64 {
        with(|m| {
            m.get(key)
                .map(|s| s.cool_until.saturating_sub(now))
                .unwrap_or(0)
        })
    }

    pub fn note_ok(key: &str) {
        with(|m| {
            let s = m.entry(key.to_string()).or_default();
            s.fails = 0;
            s.cool_until = 0;
            s.trips = 0;
        })
    }

    /// 记一次网络失败。返回 `Some(冷却毫秒)` = 这一下把它打进冷却了。
    pub fn note_net_fail(key: &str, now: u64) -> Option<u64> {
        with(|m| {
            let s = m.entry(key.to_string()).or_default();
            s.fails = s.fails.saturating_add(1);
            if s.fails < FAILS_TO_TRIP {
                return None;
            }
            s.fails = 0;
            s.trips = s.trips.saturating_add(1);
            /* 5 / 10 / 20 / 30 分钟：老挂的源不该每小时都来打扰一次 */
            let cool = COOL_BASE_MS
                .saturating_mul(1u64 << (s.trips.saturating_sub(1)).min(3))
                .min(COOL_MAX_MS);
            s.cool_until = now + cool;
            Some(cool)
        })
    }

    /// 清空所有源的冷却与连败计数（供显式用户操作 / 受节流的全冷却兜底调用）。
    pub fn reset_all() {
        with(|m| {
            for s in m.values_mut() {
                s.cool_until = 0;
                s.fails = 0;
            }
        });
    }

    /// 记录「刚刚全量放出来过」的时刻。
    pub fn mark_reset(now: u64) {
        LAST_RESET_AT.store(now, std::sync::atomic::Ordering::SeqCst);
    }

    /// 受节流的全量放行：距离上次放行不足 `gap_ms` 就拒绝（返回 false）。
    ///
    /// 为什么必须节流：以前全冷却就直接 `reset_all()`，没网的时候每一次取链
    /// 都把死源全部放出来再烧一轮预算，5 个源 × 12 秒，整条后台接力又慢又吵。
    /// 恢复网络后最多等一个 `gap_ms` 窗口就能重新全量试一次。
    pub fn try_reset_all(now: u64, gap_ms: u64) -> bool {
        let last = LAST_RESET_AT.load(std::sync::atomic::Ordering::SeqCst);
        if last > 0 && now.saturating_sub(last) < gap_ms {
            return false;
        }
        LAST_RESET_AT.store(now, std::sync::atomic::Ordering::SeqCst);
        reset_all();
        true
    }
}

/// 全冷却兜底放行的最小间隔（30 秒一次）。
const COLD_RESET_GAP_MS: u64 = 30_000;

/// 用户主动要播（锁屏/耳机按键、界面点播放/切歌）时清一次熔断冷却。
///
/// 熔断是给「没人管的后台自动接歌」省时间用的；用户点了播放就是明确的意图——
/// 2026-12-14 上午实测：断网期间所有源被熔进 10 分钟冷却，网络恢复后用户
/// 按播放，如果背着冷却再试，还是「一首也放不了」。清掉冷却让这一轮全量重试，
/// 真挂的源这一次失败后会重新熔断，代价可控。
pub fn clear_health_cooldown() {
    health::reset_all();
    health::mark_reset(wall_ms());
}

/// 这条失败像不像「网络不通」——只有这种才进熔断。
///
/// 日志里的形状（2026-12-08）：`音质 master 返回了空地址（已超时）`、
/// `yy.zddyr.top DNS 解析失败`、`api.xinghai.com 卡满 10 秒`。
/// 空地址本身不算（那是没货），但后面跟了「已超时」就算。
///
/// `pub(crate)`：`player.rs` 判「这一轮失败是断网还是歌没有」要用同一把尺子
/// （见 `relay_net_fail`），两边判据必须一致，不能各写一份。
pub(crate) fn net_like(e: &str) -> bool {
    const NEEDLES: [&str; 12] = [
        "超时", "timeout", "timed out", "dns", "DNS", "解析", "连接", "network", "Network",
        "连不上", "refused", "connect",
    ];
    NEEDLES.iter().any(|n| e.contains(n))
}

/// 这个失败是不是「**这个源**给不出可用的地址」——比 `net_like` 宽一档。
///
/// 只用于**熔断**，不能拿去判「是不是断网」（`player.rs` 的 `relay_net_fail`
/// 用的是 `net_like`：那边判错的代价是整晚吃光歌单）。
///
/// 多出来的是「无效URL」：FFAPI 这种源稳定回一句 `返回无效URL`，
/// 既不算网络失败也不算成功，以前永远漏出熔断——2026-12-09 的日志里它
/// 一轮轮地打满 25 次，一次也没被冷落过。
pub(crate) fn dead_like(e: &str) -> bool {
    net_like(e) || e.contains("无效URL") || e.contains("无效 URL")
}

/* ------------------------------------------------------------------ */
/* 设备级网络故障信号                                                    */
/* ------------------------------------------------------------------ */

/// 最近一次「设备级网络故障」的时刻（墙钟毫秒，0 = 开机以来没有过）。
///
/// 只记**整机层面**的错：DNS 解析失败、TCP 连接超时/不可达。源服务器
/// 正常应答的 404 / 空地址不算——那是「这首歌没货」，不是网断了。
///
/// 为什么需要它：`player.rs` 的 `relay_fail` 判「断网还是歌没有」靠聚合
/// 错误串，但串里白名单词和网络词经常混在一起（轻量源说「未找到可播链接」、
/// 聚合源说「取链超时」——2026-12-09 与 2026-12-14 两场事故一个形状，
/// 字符串层面分不出来，白名单先判就把 12-14 那场真断网漏成了「歌没有」，
/// relay 顺着歌单一路吃下去，最后后台永久静音）。设备级信号是第二证据：
/// **DNS 都解析不了，什么源都别想通**，这时候聚合串怎么说都不算数。
pub(crate) static NET_STORM_AT: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

/// http 宿主的失败文本里有没有「整机上不了网」的指纹。
///
/// 只收 DNS / TCP 连接层；读超时（`timed out reading response`）不收——
/// 那是服务器活着但很慢，单凭它判断网会误伤慢源。
fn device_net_dead(e: &str) -> bool {
    const NEEDLES: [&str; 7] = [
        "Dns Failed",
        "failed to lookup address",
        "Connect error",
        "Connection Failed",
        "network unreachable",
        "Network is unreachable",
        "native_tls handshake timed out",
    ];
    NEEDLES.iter().any(|n| e.contains(n))
}

/// 最近一次「任意 HTTP 请求拿到完整应答」的时刻（墙钟毫秒，0 = 没有过）。
///
/// 4xx/5xx 也算——`HTTP 410` 说明 DNS、TCP、TLS、HTTP 全链路都是通的，
/// 只是那台服务器说「没这首歌」。这是「网到底活没活着」的铁证，专门用来
/// 防设备级信号被单个死域名污染（2026-12-17 实锤：`yy.zddyr.top` 域名早死，
/// 每 30 秒刷一次 DNS 失败，把 NET_STORM_AT 一直顶在 90 秒窗口里，网明明
/// 通着，relay 却把「歌没有」判成断网，同一首死歌原地重试 24 分钟不放歌）。
pub(crate) static HTTP_OK_AT: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

/// 最近一次「播放/拉流阶段」因网络错误失败的时刻（墙钟毫秒，0 = 没有）。
///
/// 为什么单独记：取链接口偶尔能收到一个 4xx/200（更新 HTTP_OK_AT），但真正
/// 拉流/缓冲已经连续断了。2026-12-21 17:43 实锤：歌曲预取欠载 12 秒判流断后，
/// 同一首重开和下一首预取直链都 `Connect error: connection timed out`，而某个
/// 轻量接口回了个 HTTP 403，把 `net_alive_recent` 顶成 true——`judge_net_storm`
/// 因此不认断网，后台一口气跳过 97/98/99 三首。播放流本身失败是比接口应答更硬
/// 的网络证据，保留 90 秒，成功起播即清。
pub(crate) static STREAM_NET_FAIL_AT: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

pub(crate) fn mark_stream_net_fail() {
    STREAM_NET_FAIL_AT.store(wall_ms(), std::sync::atomic::Ordering::SeqCst);
}

pub(crate) fn clear_stream_net_fail() {
    STREAM_NET_FAIL_AT.store(0, std::sync::atomic::Ordering::SeqCst);
}

/// 最近 `window_ms` 毫秒内有没有发生过播放/拉流阶段的网络失败。
pub(crate) fn stream_net_fail_recent(window_ms: u64) -> bool {
    let at = STREAM_NET_FAIL_AT.load(std::sync::atomic::Ordering::SeqCst);
    at > 0 && wall_ms().saturating_sub(at) < window_ms
}

/// 最近 `window_ms` 毫秒内有任意 HTTP 请求拿到过完整应答？
///
/// 这是「网络活着」的正向证据：只要有一条请求收到了应答（哪怕 4xx），
/// 「设备断网」就不成立——断网时一条应答都不会有。
pub(crate) fn net_alive_recent(window_ms: u64) -> bool {
    let at = HTTP_OK_AT.load(std::sync::atomic::Ordering::SeqCst);
    at > 0 && wall_ms().saturating_sub(at) < window_ms
}

/// 最近 `window_ms` 毫秒内出现过设备级网络故障？
///
/// **被网络活着的铁证一票否决**：最近 30 秒内有任意 HTTP 应答完成，
/// 说明 DNS/TCP/HTTP 全通，所谓「设备级故障」必然是单个死域名在刷屏
/// （见 HTTP_OK_AT 注释），不能当断网证据用。
pub(crate) fn net_storm_recent(window_ms: u64) -> bool {
    if net_alive_recent(30_000) {
        return false;
    }
    let at = NET_STORM_AT.load(std::sync::atomic::Ordering::SeqCst);
    at > 0 && wall_ms().saturating_sub(at) < window_ms
}

/* ------------------------------------------------------------------ */
/* 宿主句柄                                                             */
/* ------------------------------------------------------------------ */

/// 取链任务的取消令牌。
///
/// 同一个脚本线程上的新任务会自增 `epoch`，旧任务的 `seq` 立刻小于它：
/// 旧任务在 `pump` / 脚本加载 / 音质循环的每个检查点发现 `cancelled()` 就
/// 收手交还线程，不再把后续切歌堵在身后（锁屏连按下一首时最明显）。
#[derive(Clone)]
struct Cancel {
    epoch: std::sync::Arc<std::sync::atomic::AtomicU64>,
    seq: u64,
}

impl Cancel {
    fn new(epoch: &std::sync::Arc<std::sync::atomic::AtomicU64>) -> Cancel {
        let seq = epoch.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
        Cancel {
            epoch: epoch.clone(),
            seq,
        }
    }

    fn cancelled(&self) -> bool {
        self.epoch.load(std::sync::atomic::Ordering::SeqCst) > self.seq
    }
}

/// 发给某个脚本线程的一条活儿。
enum Job {
    Resolve {
        platform: String,
        quality: String,
        raw: serde_json::Value,
        cookies: HashMap<String, String>,
        budget_ms: u64,
        cancel: Cancel,
        reply: Sender<Result<String, String>>,
    },
}

/// 一个脚本线程槽位：发送端 + 该槽位的任务代次。
#[derive(Clone)]
struct Slot {
    tx: Sender<Job>,
    epoch: std::sync::Arc<std::sync::atomic::AtomicU64>,
}

/// 日志口：多线程共享（脚本线程、HTTP 线程都要写）。
pub type LogFn = std::sync::Arc<dyn Fn(&str) + Send + Sync + 'static>;

/// 原生音源宿主。
///
/// **一个脚本一个常驻线程**（2026-12-04）。
///
/// 以前是单线程串行跑整条脚本链：第一个脚本卡住，后面几条连试的机会都没有。
/// 2026-12-04 的日志里就是「5 条脚本全取链超时」，而实际时间全被第一条吃掉了
/// （`[srchost] 已加载 K×H测试` 到 `已加载 星海音乐源` 相隔 138 秒）。现在每个
/// 脚本各占一个线程、各有一份 Runtime，`resolve` 把活儿**同时**发出去，
/// 谁先给出地址用谁，最坏情况是一条脚本的预算而不是全链之和。
#[derive(Clone)]
pub struct ScriptHost {
    log: LogFn,
    /// key（名字 + 正文指纹）→ 该脚本的线程
    slots: std::sync::Arc<std::sync::Mutex<HashMap<String, Slot>>>,
}

/// 脚本线程编号：HTTP 收件箱按它认领结果。
///
/// **必须全局唯一**，不能挂在 ScriptHost 上各自从 1 数：收件箱是全进程共用的，
/// 两个宿主（测试、或将来真的建两个）各发一个 1 就会互相吞结果，
/// 症状是「单个场景都好好的，两个一起跑就超时」。
static OWNER_SEQ: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);

impl ScriptHost {
    pub fn new() -> ScriptHost {
        ScriptHost::new_with_log(|_| {})
    }

    /// `log` 用来把脚本加载/报错写进 app.log（宿主线程不该直接 println）
    pub fn new_with_log<F>(log: F) -> ScriptHost
    where
        F: Fn(&str) + Send + Sync + 'static,
    {
        ScriptHost {
            log: std::sync::Arc::new(log),
            slots: std::sync::Arc::new(std::sync::Mutex::new(HashMap::new())),
        }
    }

    /// 取这个脚本的线程；没有就起一个（线程一启动就自己加载脚本）。
    fn slot_for(&self, source: &ChainSource) -> Result<Slot, String> {
        let key = source.key();
        let mut slots = match self.slots.lock() {
            Ok(g) => g,
            Err(_) => return Err("音源宿主锁损坏".into()),
        };
        if let Some(slot) = slots.get(&key) {
            return Ok(slot.clone());
        }
        /*
         * 上限 16 个槽。
         *
         * key 带正文指纹，用户每换一次脚本版本就是一个新 key。不清的话
         * 旧线程会一直抱着自己的 Runtime 等活儿（永不退出），换几次就攒一堆。
         * 真到上限就整批清掉：drop Sender 让旧线程自己退出，下次用到再重新加载
         * （几百毫秒），比在后台长期挂着十几个 JS 引擎划算得多。
         */
        if slots.len() >= 16 {
            slots.clear();
        }
        let (tx, rx) = channel::<Job>();
        let owned = source.clone();
        let log = self.log.clone();
        let owner = OWNER_SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        std::thread::Builder::new()
            .name(format!("shuyin-src:{}", source.label()))
            .spawn(move || slot_main(owned, log, rx, owner))
            .map_err(|e| format!("{}: 取链线程起不来 {e}", source.label()))?;
        let slot = Slot {
            tx,
            epoch: std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0)),
        };
        slots.insert(key, slot.clone());
        Ok(slot)
    }

    /// 作废某条脚本上正在跑的旧任务（不新建槽位；线程空闲时是空操作）。
    fn cancel_running(&self, key: &str) {
        if let Ok(slots) = self.slots.lock() {
            if let Some(slot) = slots.get(key) {
                slot.epoch.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
        }
    }

    /// 并发跑整条脚本链：谁先给出 URL 用谁，等待上限是**一条脚本**的预算。
    ///
    /// 预算语义（2026-11-26 定：每条脚本一份）在 2026-12-04 又往前走了一步：
    /// 既然每条脚本各占一个线程，就没必要串着等——串行时最坏是 n × budget
    /// （5 条 × 30s = 150s，保活都撑不到），并发后最坏就是 budget。
    pub fn resolve(
        &self,
        scripts: &[ChainSource],
        platform: &str,
        quality: &str,
        raw: &serde_json::Value,
        cookies: &HashMap<String, String>,
        budget_ms: u64,
    ) -> Result<String, String> {
        self.resolve_excluding(scripts, platform, quality, raw, cookies, budget_ms, &[])
    }

    /// 同 [`Self::resolve`]，但**不要** `deny` 里那几条地址。
    ///
    /// 用途只有一个：探活发现某条直链根本不是音频（平台回了 404 / 一页 HTML，
    /// 网易那条免登录 `outer/url` 对会员歌就是这样）。那条链接是**这首歌**在这个
    /// 源上的答案，换首歌就变了——但同一首歌换**另一个源**往往有真音频。
    /// 把死链列进 `deny`，下次就等别的源给地址，而不是又拿同一条去撞墙。
    ///
    /// 全部源都只给出被拒的地址时返回 `Err`（调用方据此跳过这一首）。
    pub fn resolve_excluding(
        &self,
        scripts: &[ChainSource],
        platform: &str,
        quality: &str,
        raw: &serde_json::Value,
        cookies: &HashMap<String, String>,
        budget_ms: u64,
        deny: &[String],
    ) -> Result<String, String> {
        self.resolve_impl(scripts, platform, quality, raw, cookies, budget_ms, deny)
    }

    #[allow(clippy::too_many_arguments)]
    fn resolve_impl(
        &self,
        scripts: &[ChainSource],
        platform: &str,
        quality: &str,
        raw: &serde_json::Value,
        cookies: &HashMap<String, String>,
        budget_ms: u64,
        deny: &[String],
    ) -> Result<String, String> {
        if scripts.is_empty() {
            return Err("没有可用音源脚本".into());
        }
        let per = Duration::from_millis(budget_ms.max(1_500));
        let mut errs: Vec<String> = Vec::new();

        // ① 全部发出去（不等）
        /*
         * 第 4 项是「这条活是什么时候发出去的」。
         *
         * 有了它才能判「这一次失败是秒回（真没货）还是把预算耗光了才回」——
         * 星海 / 星澜每分钟都报「音质 128k 返回了空地址」，可它们其实是跑满
         * 6 秒 / 档之后才说没货的（2026-12-09 日志：175 次、中位 18 秒）。
         * 光看错误串永远认不出它们是死源。
         */
        type Pending = (
            String,
            String,
            std::sync::mpsc::Receiver<Result<String, String>>,
            u64,
            Cancel,
        );
        let mut wait: Vec<Pending> = Vec::new();
        /*
         * 先按「健康度」分两堆。冷却中的直接不发包——这一步省下的是**整首的
         * 等待预算**：`resolve` 是「等到最慢那个才收工」，死掉的源会把 9 秒
         * （锁屏接歌）/ 20 秒（预取）整个吃满。
         */
        let now = wall_ms();
        let mut live: Vec<&ChainSource> = Vec::new();
        let mut cooled: Vec<&ChainSource> = Vec::new();
        for source in scripts {
            // 空正文十有八九是清单损坏 / 取 code 失败。直接报出来比让它
            // 去 QuickJS 里抛一个「语法错误」更容易定位。
            if source.code.trim().is_empty() {
                errs.push(format!("{}: 脚本正文是空的", source.label()));
                continue;
            }
            if health::cooling(&source.key(), now) {
                cooled.push(source);
            } else {
                live.push(source);
            }
        }
        /*
         * 全都在冷却：**受节流地**给这一轮一次机会。
         *
         * 以前这里无条件 `reset_all()`，网络断着的时候每次取链都把死源全部
         * 放出来再各烧一轮预算。现在 30 秒最多放行一次；节流窗内直接快速
         * 返回「全部冷却中」，让上层按等源处理，别再吃歌单。
         */
        if live.is_empty() && !cooled.is_empty() {
            let now2 = wall_ms();
            if health::try_reset_all(now2, COLD_RESET_GAP_MS) {
                (self.log)(&format!(
                    "[srchost] {} 个音源全在冷却 -> 清空冷却，给这一轮一次机会",
                    cooled.len()
                ));
                live = std::mem::take(&mut cooled);
            } else {
                let mut msg = String::from("全部冷却中");
                for source in cooled {
                    let left = health::cool_left(&source.key(), now2) / 1000;
                    errs.push(format!("{}: 冷却中（还剩 {left}s）", source.label()));
                }
                if !errs.is_empty() {
                    msg.push('：');
                    msg.push_str(&errs.join("；"));
                }
                return Err(msg);
            }
        }
        /*
         * 其余在冷却的源：旧任务一律作废（不新发活儿），并把冷却状态写进
         * 错误串（上层 `relay_net_fail` / `judge_net_storm` 据此判「等源」）。
         */
        for source in cooled {
            self.cancel_running(&source.key());
            errs.push(format!(
                "{}: 冷却中（还剩 {}s）",
                source.label(),
                health::cool_left(&source.key(), now) / 1000
            ));
        }
        for source in live {
            let slot = match self.slot_for(source) {
                Ok(slot) => slot,
                Err(e) => {
                    errs.push(e);
                    continue;
                }
            };
            let (rtx, rrx) = channel();
            /* 新任务在发送前抢代次：同槽位正在跑的旧任务立刻变成「已取消」 */
            let cancel = Cancel::new(&slot.epoch);
            let job = Job::Resolve {
                platform: platform.to_string(),
                quality: quality.to_string(),
                raw: raw.clone(),
                cookies: cookies.clone(),
                budget_ms: per.as_millis() as u64,
                cancel: cancel.clone(),
                reply: rtx,
            };
            if slot.tx.send(job).is_err() {
                errs.push(format!("{}: 取链线程已退出", source.label()));
                continue;
            }
            wait.push((source.key(), source.label(), rrx, wall_ms(), cancel));
        }

        /*
         * ② 收结果：**首选脚本有优先权，但不白等**。
         *
         * 全并发了，「谁先回用谁」会丢掉用户配的顺序——第一位的脚本通常是
         * 他自己最信的那条（其它几条可能是聚合源、会返回试听片段）。
         * 所以给首选一个宽限窗：窗内只认它；窗内它没回来、别的脚本先回了，
         * 结果先存着（不丢）；它一失败/宽限一到就立刻用存下来的。
         * 这样既有优先级，又不会因为第一条慢就把已经拿到的地址扔掉。
         */
        const GRACE: Duration = Duration::from_millis(2_500);
        let grace = wall_ms() + GRACE.as_millis() as u64;
        let deadline = wall_ms() + per.as_millis() as u64;
        let mut fallback: Option<String> = None;
        let total = wait.len();
        let mut taken: Vec<bool> = vec![false; total];
        /*
         * 失败记账：只有**网络层**失败才计入熔断。
         *
         * 「这首歌没货」（空地址）和「脚本不支持这个平台」换首歌/换个平台就好了，
         * 拿它们熔断会让冷门歌连累整晚的取链。
         */
        /*
         * 满预算的比例线。到这条线还不出链，就算这个源「这次白等了」。
         *
         * 0.82 而不是 1.0：预算和实际耗时总有几十毫秒抖动，卡死在 1.0 上
         * 会让真正的死源永远差一口气命中。
         */
        let slow_ms = (per.as_millis() as u64) * 82 / 100;
        let note_fail = |key: &str, e: &str, slow: bool| -> String {
            /*
             * 被同槽位新任务抢占而取消：不是源的错，不记熔断/连败。
             */
            if e.contains("取链已取消") {
                return e.to_string();
            }
            /*
             * 三种都算「这个源给不出可用的地址」：
             *   · 网络层失败（超时 / DNS / 连不上）——`net_like`；
             *   · 明确回了「无效URL」——FFAPI 这类，一路都在回这句，
             *     既不算成功也不算失败，以前永远漏出熔断；
             *   · 没报错、但把整档预算耗光才说没货——星海 / 星澜的真身。
             */
            let why = if dead_like(e) {
                "网络/地址无效"
            } else if slow {
                "耗尽取链预算"
            } else {
                return e.to_string();
            };
            match health::note_net_fail(key, wall_ms()) {
                Some(ms) => format!("{e}（{why}，连续失败，冷却 {} 分钟）", ms / 60_000),
                None => e.to_string(),
            }
        };
        loop {
            let mut alive = 0usize;
            for i in 0..total {
                if taken[i] {
                    continue;
                }
                let (key, label, rx, started, _) = &wait[i];
                match rx.try_recv() {
                    Ok(Ok(url)) if !url.is_empty() => {
                        taken[i] = true;
                        /*
                         * 这条地址刚被探活判死（不是音频 / 403）：**不算它出链**。
                         * 既不能拿去用，也不能记「健康」——它给的就是死的。
                         */
                        if deny.iter().any(|d| *d == url) {
                            errs.push(format!("{label}: 只给出同一条失效链接"));
                            continue;
                        }
                        /* 出链了就复活，冷却 / 连败计数一起清 */
                        health::note_ok(key);
                        // 首选直接交付：用户配的顺序就是答案
                        if i == 0 || wall_ms() >= grace || fallback.is_some() {
                            return Ok(url);
                        }
                        // 非首选、还在宽限窗里：先压着，继续等首选
                        fallback = Some(url);
                    }
                    Ok(Ok(_)) => {
                        taken[i] = true;
                        /*
                         * 「没货」要看它是**怎么**说的。
                         *
                         * 秒回一句「没货」= 这个源确实没这首（换首歌它就有了），
                         * 不该熔断。把整档预算跑满才说「没货」= 它根本没在干活，
                         * 只是拖到超时再报一句好听的话——星海 175 次、星澜 141 次
                         * 全是这个形态（2026-12-09）。
                         */
                        let slow = wall_ms().saturating_sub(*started) >= slow_ms;
                        errs.push(format!(
                            "{label}: {}",
                            note_fail(key, "返回了空地址", slow)
                        ));
                    }
                    Ok(Err(e)) => {
                        taken[i] = true;
                        let slow = wall_ms().saturating_sub(*started) >= slow_ms;
                        errs.push(format!("{label}: {}", note_fail(key, &e, slow)));
                    }
                    Err(std::sync::mpsc::TryRecvError::Empty) => alive += 1,
                    Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                        taken[i] = true;
                        errs.push(format!("{label}: 取链线程已退出"));
                    }
                }
            }
            // 首选已经定局（成功会直接 return / 失败会从 alive 里消失）：
            // 这时候再压着 fallback 就没意义了
            if let Some(u) = &fallback {
                if (total > 0 && taken[0]) || wall_ms() >= grace {
                    return Ok(u.clone());
                }
            }
            if alive == 0 {
                // 全都有结论了：还有 fallback 就交出去
                if let Some(u) = fallback {
                    return Ok(u);
                }
                break;
            }
            if wall_ms() >= deadline {
                if let Some(u) = fallback {
                    return Ok(u);
                }
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        /*
         * 失败要**报全**：以前只留最后一条，relay 日志里只剩
         * "K×H测试: 取链超时（已超时）"，第二条到底试没试过、为什么死，
         * 日志完全看不出来——2026-11-26 那轮排查就是这么被带偏的。
         */
        for (i, (key, label, _, _, cancel)) in wait.iter().enumerate() {
            if !taken[i] {
                if cancel.cancelled() {
                    errs.push(format!("{label}: 取链已取消"));
                    continue;
                }
                /* 抽水抽到 deadline = 这条源没在预算里给出地址，一定是白等满 */
                let e = note_fail(key, "取链超时", true);
                errs.push(format!("{label}: {e}"));
            }
        }
        Err(errs.join("；"))
    }
}

/* ------------------------------------------------------------------ */
/* 宿主线程                                                             */
/* ------------------------------------------------------------------ */

struct Loaded {
    /// 持有它只为「别让 runtime 提前 drop」——脚本上下文挂在它身上
    #[allow(dead_code)]
    rt: Runtime,
    ctx: Context,
    inited: serde_json::Value,
    cookies: Rc<RefCell<HashMap<String, String>>>,
}

/// 单个脚本的常驻线程：加载一次，之后每条活儿复用同一个 Runtime。
///
/// `owner` 会在超时重建 Runtime 时重新分配：旧 Runtime 还在路上的 HTTP 结果
/// 即使晚到，也属于旧 owner，不会被新 Runtime 的 `__lx_poll` 收走（收件箱是
/// 全进程共用的，同一个 owner 虽然靠全局递增的请求 id 不会错配，但旧结果会
/// 一直留在新线程的收件箱里直到水位清空，换 owner 更干净）。
fn slot_main(source: ChainSource, log: LogFn, rx: std::sync::mpsc::Receiver<Job>, mut owner: u32) {
    let label = source.label();
    /*
     * 线程一起来就加载。
     *
     * 加载要跑一遍脚本体里的顶层代码（有些脚本在 setTimeout 里才 send inited），
     * 通常几百毫秒到 1 秒。放在第一条活儿之前做，就不吃取链的预算——
     * 以前是在同一条线程里「加载 + 取链」串着算，第一个脚本光加载就占掉一截。
     */
    let mut loaded = match load_script(&source, &HashMap::new(), &log, owner, None) {
        Ok(l) => Some(l),
        // 加载失败不杀线程：cookie 变了/清单刚修好时下一条活儿再试一次
        Err(e) => {
            log(&format!("[srchost] {label} 预加载失败: {e}"));
            None
        }
    };

    while let Ok(job) = rx.recv() {
        let Job::Resolve { platform, quality, raw, cookies, budget_ms, cancel, reply } = job;
        if cancel.cancelled() {
            let _ = reply.send(Err("取链已取消".into()));
            continue;
        }
        let t0 = Instant::now();
        let mut left_budget = budget_ms;
        let mut skip_quality = 0usize;
        let r = loop {
            if cancel.cancelled() {
                break Err("取链已取消".to_string());
            }
            if loaded.is_none() {
                match load_script(&source, &cookies, &log, owner, Some(&cancel)) {
                    Ok(l) => loaded = Some(l),
                    Err(e) => break Err(e),
                }
            }
            if cancel.cancelled() {
                break Err("取链已取消".to_string());
            }
            let l = loaded.as_mut().unwrap();
            // cookie 每轮可能变（用户刚登录），取链前刷一遍
            *l.cookies.borrow_mut() = cookies.clone();
            let inited = l.inited.clone();
            let res = l.ctx.with(|ctx| {
                resolve_in(
                    &ctx,
                    &inited,
                    &platform,
                    &quality,
                    &raw,
                    left_budget,
                    skip_quality,
                    Some(&cancel),
                )
            });
            match res {
                Ok(url) => break Ok(url),
                Err(f) if f.cancelled => {
                    /*
                     * 被同槽位的新任务抢占时脚本可能正卡在一个等不到回调的
                     * Promise 里（或刚好已到超时边界）。这个 Runtime 不再可信，
                     * 必须丢掉重建——否则下一个任务会在残留的死 Promise 上
                     * 继续空等满预算（测试 `timeout_rebuilds_runtime_for_next_call`
                     * 与「抢占后旧 Runtime 污染新任务」都是这条）。
                     */
                    loaded = None;
                    owner = OWNER_SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    break Err(f.msg);
                }
                Err(f) if f.timeout_at.is_some() => {
                    let idx = f.timeout_at.unwrap_or(0);
                    let levels = quality_ladder(&inited, &platform, &quality).len();
                    let used = t0.elapsed().as_millis() as u64;
                    let remain = budget_ms.saturating_sub(used);
                    /*
                     * 预算到点是被 pump 强行收尾的：脚本里可能留着等不到回调的
                     * Promise（星海顶层 `tokenPromise` 就是），旧 Runtime 里的
                     * 状态已经不可信，必须整个丢掉重建，不能让下一档/下一首继续
                     * 在这些死 Promise 上空等满预算。
                     *
                     * 2026-12-21 实锤：后台星海每一首都是「音质 128k: 取链超时」，
                     * 12 秒里一条 HTTP 日志都没有；同一时刻回前台同一首 1 秒出链。
                     * 根因就是 `__lx_start` 清掉 waiters，把脚本加载时已经发出的
                     * 令牌请求回调抹了，`tokenPromise` 永不落定。
                     */
                    loaded = None;
                    owner = OWNER_SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if idx + 1 < levels && remain >= 600 {
                        log(&format!(
                            "[srchost] {label} 音质档超时 -> 重建脚本运行时，换下一档再试（剩 {remain}ms）"
                        ));
                        skip_quality = idx + 1;
                        left_budget = remain;
                        continue;
                    }
                    break Err(f.msg);
                }
                Err(f) => break Err(f.msg),
            }
        };
        let ms = t0.elapsed().as_millis();
        /*
         * **慢的 / 失败的一律留痕**（2026-12-04）。
         *
         * 后台 relay 只剩「K×H测试: 取链超时」这一句话：调用方到底卡在哪，
         * 日志里一点痕迹都没有 —— 2026-12-04 那轮「5 条脚本全超时」就是
         * 这么瞎猜的。正常取链 1~3 秒，一天几十万次不能全记，只记慢的和失败的。
         */
        if r.is_err() || ms > 3_000 {
            match &r {
                Ok(_) => log(&format!("srchost resolve {label} ok {ms}ms")),
                Err(e) if e.contains("取链已取消") => {
                    log(&format!("srchost resolve {label} 已取消 {ms}ms"))
                }
                Err(e) => log(&format!("srchost resolve {label} fail {ms}ms: {e}")),
            }
        }
        let _ = reply.send(r);
    }
    log(&format!("[srchost] {label} 卸载"));
}

fn load_script(
    source: &ChainSource,
    cookies: &HashMap<String, String>,
    log: &LogFn,
    owner: u32,
    cancel: Option<&Cancel>,
) -> Result<Loaded, String> {
    if source.code.trim().is_empty() {
        return Err("脚本正文是空的".into());
    }
    if cancel.map(|c| c.cancelled()).unwrap_or(false) {
        return Err("取链已取消".into());
    }
    let code = &source.code;
    let rt = Runtime::new().map_err(|e| format!("QuickJS 初始化失败: {e}"))?;
    let ctx = Context::full(&rt).map_err(|e| format!("QuickJS 上下文失败: {e}"))?;
    let jar = Rc::new(RefCell::new(cookies.clone()));
    ctx.with(|ctx| -> Result<(), String> {
        install_host(&ctx, jar.clone(), log, owner)?;
        // 与 Worker 版一致：脚本体在全局作用域直接执行（洛雪脚本依赖顶层声明可见）
        ctx.eval::<(), _>(code.as_bytes())
            .map_err(|e| format!("脚本执行出错: {}", js_err(&ctx, e)))?;
        // 有些脚本在 setTimeout 里才 send('inited')：给它几拍
        pump(&ctx, wall_ms() + 3_000, cancel);
        if cancel.map(|c| c.cancelled()).unwrap_or(false) {
            return Err("取链已取消".into());
        }
        Ok(())
    })?;
    let inited = ctx.with(|ctx| -> Result<serde_json::Value, String> {
        let raw: String = ctx
            .eval("JSON.stringify(globalThis.__lx_inited || { sources: {} })")
            .map_err(|e| format!("读不到 inited: {}", js_err(&ctx, e)))?;
        Ok(serde_json::from_str(&raw).unwrap_or_else(|_| serde_json::json!({ "sources": {} })))
    })?;
    log(&format!("[srchost] 已加载 {}（{} 字）", source.label(), code.len()));
    Ok(Loaded {
        rt,
        ctx,
        inited,
        cookies: jar,
    })
}

/// 调脚本请求处理器时的失败：区分「超时被强行打断」和普通报错。
#[derive(Debug)]
struct HandlerFail {
    msg: String,
    timed_out: bool,
    cancelled: bool,
}

/// 一条脚本取链失败的汇总（带上超时发生在哪一档，便于重载后跳过它）。
struct ScriptFail {
    msg: String,
    timeout_at: Option<usize>,
    cancelled: bool,
}

/// 在一个脚本上下文里按音质阶梯调 `musicUrl`。
#[allow(clippy::too_many_arguments)]
fn resolve_in(
    ctx: &Ctx<'_>,
    inited: &serde_json::Value,
    platform: &str,
    quality: &str,
    raw: &serde_json::Value,
    budget_ms: u64,
    skip_quality: usize,
    cancel: Option<&Cancel>,
) -> Result<String, ScriptFail> {
    let cancelled_now = || cancel.map(|c| c.cancelled()).unwrap_or(false);
    if cancelled_now() {
        return Err(ScriptFail {
            msg: "取链已取消".into(),
            timeout_at: None,
            cancelled: true,
        });
    }
    /*
     * 脚本显式声明了「支持哪些平台」时，没声明的一律不调——和前端
     * `SourceManager.chainFor(platform)` 的过滤一致。只声明了 tx 的脚本
     * 去试 wy，除了白等一轮没有任何好处。
     * `sources` 是空对象（脚本压根没 send('inited')）时不拦：让它试一次，
     * 有些源是「请求时才懒加载」的。
     */
    let declared = inited.get("sources").and_then(|s| s.as_object());
    if let Some(map) = declared {
        if !map.is_empty() && !map.contains_key(platform) {
            return Err(ScriptFail {
                msg: format!("音源未声明支持 {platform}"),
                timeout_at: None,
                cancelled: false,
            });
        }
    }
    let ladder = quality_ladder(inited, platform, quality);
    let start = skip_quality.min(ladder.len());
    if start >= ladder.len() {
        return Err(ScriptFail {
            msg: "取链失败".into(),
            timeout_at: None,
            cancelled: false,
        });
    }
    /* 墙钟（见 `wall_ms` 的注释：Instant 在 iOS 进程挂起期间不走） */
    let deadline = wall_ms() + budget_ms;
    let mut last = String::from("取链失败");
    let slots = ladder.len();
    for (i, q) in ladder.iter().enumerate().skip(start) {
        if cancelled_now() {
            return Err(ScriptFail {
                msg: "取链已取消".into(),
                timeout_at: None,
                cancelled: true,
            });
        }
        let left = deadline.saturating_sub(wall_ms());
        if left == 0 {
            return Err(ScriptFail {
                msg: format!("{last}（已超时）"),
                timeout_at: None,
                cancelled: false,
            });
        }
        /*
         * **每一档均分剩余预算，别让第一档吃光全部。**
         *
         * 2026-12-05 日志（batch15/19）：锁屏切歌 52 次取链只有 4 次成功，
         * 失败清一色是「音质 master 返回了空地址（已超时）」—— 20 秒预算
         * 全被 master 这一档耗掉了。`call_handler` 是「跑到 deadline 才回来」
         * 的抽水循环，第一档接不通就抽到点，循环进第二档时 `left == 0`，
         * 320k / 128k 一次都没试过。
         *
         * 而前端那条路每档各给一份独立预算、还能逐级降，所以「前台放得出来、
         * 锁屏放不出来」。
         *
         * 按「剩余预算 / 剩余档数」切：20 秒 6 档就是每档 3.3 秒，最后一档
         * 也一定轮得到。下限 2.5 秒（够一次完整 musicUrl），上限 6 秒
         * （只有一档时别把整轮预算都押上去傻等）。
         */
        let slice = (left / (slots - i).max(1) as u64).clamp(2_500, 6_000).min(left);
        let sub_deadline = wall_ms() + slice;
        let payload = serde_json::json!({
            "source": platform,
            "action": "musicUrl",
            "info": { "type": q, "musicInfo": raw },
        });
        match call_handler(ctx, &payload, sub_deadline, cancel) {
            Ok(url) if !url.is_empty() => return Ok(url),
            Ok(_) => last = format!("音质 {q} 返回了空地址"),
            Err(e) if e.cancelled => {
                return Err(ScriptFail {
                    msg: "取链已取消".into(),
                    timeout_at: None,
                    cancelled: true,
                });
            }
            Err(e) if e.timed_out => {
                return Err(ScriptFail {
                    msg: format!("音质 {q}: {}", e.msg),
                    timeout_at: Some(i),
                    cancelled: false,
                });
            }
            Err(e) => last = format!("音质 {q}: {}", e.msg),
        }
    }
    Err(ScriptFail {
        msg: last,
        timeout_at: None,
        cancelled: false,
    })
}

/// 把请求音质压到 `cap` 这一档（比它高的都换成它）。
///
/// 「用户已经在等」的那条路（锁屏点下一曲 / 曲终接歌 / 断链重取）用它。
/// 封顶值在 `player::LIVE_CAP`，现在是 `flac`——2026-12-10 的日志证明封在 320k
/// 会把「只有 flac 有货」的那些源整个封死（后台全败、前台同源一秒出链）。
///
/// 预取（`ahead`）**不用**它：那条路有 20 秒，按用户设的音质慢慢试。预取成功
/// 之后接歌直接用现成的直链，音质照样是用户要的那档；只有预取没赶上、要现场
/// 取链时，才退到 `LIVE_CAP` 保个「有声音」。
pub fn cap_quality(wanted: &str, cap: &str) -> String {
    let rank = |q: &str| QUALITY_ORDER.iter().position(|x| *x == q);
    match (rank(wanted), rank(cap)) {
        (Some(a), Some(b)) if a > b => cap.to_string(),
        _ => wanted.to_string(),
    }
}

/// 请求档 + 逐级往下（脚本没声明的档位跳过）。
///
/// ## 只留三档：请求档 → 320k → 128k
///
/// 前端是「每档各给 6 秒」，所以六档全试得起。原生没有那个预算：
/// 锁屏点下一曲只等 9 秒、预取 20 秒，按全档位摊下来每档两秒多，
/// master/atmos/hires/flac24bit 这几个几乎永远没货的档位会把时间吃干，
/// 真正能出链的 320k 一次都轮不到——2026-12-05 那批日志就是这个形状
/// （52 次取链 4 次成功，失败全是「master 已超时」）。
///
/// 砍掉中间档的代价是「本来只能出 flac 的那首歌会降到 320k」，
/// 但换回来的是「有声音」。后台播放里这条取舍不用犹豫。
fn quality_ladder(inited: &serde_json::Value, platform: &str, wanted: &str) -> Vec<String> {
    /*
     * inited 的形状（洛雪约定）：
     *   { sources: { kg: { qualitys: ['128k','320k','flac'], ... } } }
     * 有些脚本不写 qualitys —— 那就别拦，按请求档直接试一次。
     */
    let supported: Vec<String> = inited
        .get("sources")
        .and_then(|s| s.get(platform))
        .and_then(|p| p.get("qualitys"))
        .and_then(|q| q.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str()).map(|s| s.to_string()).collect())
        .unwrap_or_default();
    let wanted = if wanted.is_empty() { "320k" } else { wanted };
    let rank = |q: &str| QUALITY_ORDER.iter().position(|x| *x == q);
    let mut out = vec![wanted.to_string()];
    for q in ["320k", "128k"] {
        /* 只往下降：请求档是 128k 时不该反手去要 320k */
        if let (Some(a), Some(b)) = (rank(q), rank(wanted)) {
            if a >= b {
                continue;
            }
        }
        let ok = supported.is_empty() || supported.iter().any(|s| s == q);
        if ok && !out.iter().any(|o| o == q) {
            out.push(q.to_string());
        }
    }
    out
}

/// 调脚本的 request 处理器，抽完微任务与定时器后取结果。
fn call_handler(
    ctx: &Ctx<'_>,
    payload: &serde_json::Value,
    deadline_at: u64,
    cancel: Option<&Cancel>,
) -> Result<String, HandlerFail> {
    if cancel.map(|c| c.cancelled()).unwrap_or(false) {
        return Err(HandlerFail {
            msg: "取链已取消".into(),
            timed_out: false,
            cancelled: true,
        });
    }
    let lit = json_literal(payload);
    ctx.eval::<(), _>(format!("globalThis.__lx_start({lit})").as_bytes())
        .map_err(|e| HandlerFail {
            msg: format!("调用处理器失败: {}", js_err(ctx, e)),
            timed_out: false,
            cancelled: false,
        })?;
    pump(ctx, deadline_at, cancel);
    if cancel.map(|c| c.cancelled()).unwrap_or(false) {
        return Err(HandlerFail {
            msg: "取链已取消".into(),
            timed_out: false,
            cancelled: true,
        });
    }
    let cancelled: bool = ctx
        .eval("!!globalThis.__lx_state.cancelled")
        .unwrap_or(false);
    if cancelled {
        return Err(HandlerFail {
            msg: "取链已取消".into(),
            timed_out: false,
            cancelled: true,
        });
    }
    let done: bool = ctx.eval("globalThis.__lx_state.done").unwrap_or(false);
    if !done {
        return Err(HandlerFail {
            msg: "取链超时".into(),
            timed_out: true,
            cancelled: false,
        });
    }
    /*
     * 预算到点是被 `pump` **强制**置 `done = true` 的：这时 `value` 还是空的，
     * 以前会被当成「脚本答了空地址」返回 `Ok("")`，于是 relay 拿到的失败串是
     * 「音质 128k 返回了空地址」——被 `relay_net_fail` 的白名单判成「歌没有」，
     * 断网/超时也照样往后跳。
     *
     * 2026-12-16 13:18 实锤：三聚合源每次都在 9003ms（9s 预算分三档 × 3s）报
     * 「音质 128k 返回了空地址」，relay 连跳 朵→此生过半→下辈子→春天里 四首，
     * 又重试一轮再吃四首；用户一打开 App 前台 1.5s 就出链了。
     *
     * 超时是「没结论」，不是「没这首歌」：必须报成错，而且带「取链超时」字样，
     * 让 `relay_fail`/`judge_net_storm` 按断网停原地，别动歌单。
     */
    let timed_out: bool = ctx.eval("!!globalThis.__lx_state.timedout").unwrap_or(false);
    if timed_out {
        return Err(HandlerFail {
            msg: "取链超时".into(),
            timed_out: true,
            cancelled: false,
        });
    }
    let err: String = ctx.eval("globalThis.__lx_state.error").unwrap_or_default();
    if !err.is_empty() {
        return Err(HandlerFail {
            msg: err.trim().to_string(),
            timed_out: false,
            cancelled: false,
        });
    }
    let v: String = ctx.eval("globalThis.__lx_state.value").unwrap_or_default();
    Ok(v)
}

/// 抽微任务 + 收割 HTTP + 跑到期的定时器，直到 Promise 落定或到点。
///
/// HTTP 是异步的：请求线程把结果放进收件箱，这里每拍 `__lx_harvest()` 一次，
/// 把 promise resolve 掉，紧接着的 `execute_pending_job()` 就会跑 `.then`。
/// 顺序不能反——先收割再跑微任务，否则这一拍的结果要等到下一拍（多 12ms）。
fn pump(ctx: &Ctx<'_>, deadline_at: u64, cancel: Option<&Cancel>) {
    let cancelled = || cancel.map(|c| c.cancelled()).unwrap_or(false);
    loop {
        if cancelled() {
            let _ = ctx.eval::<(), _>(
                "globalThis.__lx_state.cancelled = true; globalThis.__lx_state.done = true",
            );
            return;
        }
        while ctx.execute_pending_job() {}
        if ctx.eval::<bool, _>("globalThis.__lx_state.done").unwrap_or(true) {
            return;
        }
        let _ = ctx.eval::<i32, _>("globalThis.__lx_harvest()");
        while ctx.execute_pending_job() {}
        if ctx.eval::<bool, _>("globalThis.__lx_state.done").unwrap_or(true) {
            return;
        }
        let left = ctx.eval::<i32, _>("globalThis.__lx_tick()").unwrap_or(0);
        if ctx.eval::<bool, _>("globalThis.__lx_state.done").unwrap_or(true) {
            return;
        }
        if cancelled() {
            let _ = ctx.eval::<(), _>(
                "globalThis.__lx_state.cancelled = true; globalThis.__lx_state.done = true",
            );
            return;
        }
        if wall_ms() >= deadline_at {
            /* 超时也把状态标成已决，免得下一轮读到上一首的残留；
             * `timedout` 让 `call_handler` 能区分「超时」和「脚本真的答了空地址」 */
            let _ = ctx.eval::<(), _>(
                "globalThis.__lx_state.timedout = true; globalThis.__lx_state.done = true",
            );
            return;
        }
        // 有请求在路上时别睡太久：4ms 一拍能早点把结果交回脚本
        let ms = if left > 0 || pending() > 0 { 4 } else { 12 };
        std::thread::sleep(Duration::from_millis(ms));
    }
}

/// 墙钟毫秒。
///
/// **超时一律用它，不用 `Instant`**：iOS 把进程挂起时 `mach_absolute_time`
/// （`Instant` 的底层）跟着停，等进程被唤醒，deadline 一看「还没到」——
/// 2026-12-04 日志里那条 `srchost resolve 星海音乐源 fail 400559ms`
/// 就是这么来的：真实墙钟过去 400 秒，脚本却以为自己只跑了 20 秒。
/// 墙钟在挂起期间照走，醒来立刻认输，不再白等一轮。
fn wall_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 还在路上的请求数。
fn pending() -> u32 {
    http_box().inflight.load(std::sync::atomic::Ordering::SeqCst)
}

fn js_err(ctx: &Ctx<'_>, e: rquickjs::Error) -> String {
    // QuickJS 的异常对象能拿到 message，拿不到就退回 Display
    match e {
        rquickjs::Error::Exception => ctx
            .catch()
            .as_exception()
            .and_then(|ex| ex.message())
            .unwrap_or_else(|| "脚本异常".into()),
        other => other.to_string(),
    }
}

/// JSON → JS 字面量。U+2028/U+2029 在 JS 里会截断字符串，必须转义。
fn json_literal(v: &serde_json::Value) -> String {
    serde_json::to_string(v)
        .unwrap_or_else(|_| "null".into())
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

/* ------------------------------------------------------------------ */
/* 出网桥                                                               */
/* ------------------------------------------------------------------ */

/// 平台登录 cookie 按域名注入（与前端 `COOKIE_HOSTS` 同一张表）。
fn platform_of_host(host: &str) -> Option<&'static str> {
    let h = host.to_ascii_lowercase();
    if h == "music.163.com" || h.ends_with(".music.163.com") {
        Some("wy")
    } else if h == "y.qq.com" || h.ends_with(".y.qq.com") {
        Some("tx")
    } else if h == "kuwo.cn" || h.ends_with(".kuwo.cn") {
        Some("kw")
    } else if h == "kugou.com" || h.ends_with(".kugou.com") {
        Some("kg")
    } else {
        None
    }
}

/// 合并 cookie：同名以脚本自己写的为准，登录凭证补在后面（前端 `mergeCookie` 同义）
fn merge_cookie(existing: &str, login: &str) -> String {
    let mut bag: Vec<(String, String)> = Vec::new();
    for part in existing.split(';') {
        let mut it = part.splitn(2, '=');
        let k = it.next().unwrap_or("").trim().to_string();
        let v = it.next().unwrap_or("").trim().to_string();
        if !k.is_empty() {
            bag.push((k, v));
        }
    }
    for part in login.split(';') {
        let mut it = part.splitn(2, '=');
        let k = it.next().unwrap_or("").trim().to_string();
        let v = it.next().unwrap_or("").trim().to_string();
        if !k.is_empty() && !bag.iter().any(|(n, _)| *n == k) {
            bag.push((k, v));
        }
    }
    bag.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("; ")
}

/* ------------------------------------------------------------------ */
/* 异步 HTTP 桥                                                         */
/* ------------------------------------------------------------------ */

/// 请求收件箱：id → 已完成的结果（JSON 文本）。
///
/// ## 为什么必须是异步的（2026-12-04）
///
/// 原来的桥是**同步**的：脚本 `await lx.request(...)` 一挂，QuickJS 那条线程
/// 就停在 ureq 的 `read` 里，`resolve_in` 的 deadline 完全打断不了它。
/// 于是一个 musicUrl 打 4~5 个接口、每个卡满超时，一条脚本就是两分钟；
/// 5 条脚本串行 190 秒——这是「曲终接不上、后台一直加载」的本体。
///
/// 现在请求丢到独立线程，JS 侧只拿一个 id，pump 循环里收割：
///   · deadline 真的能生效（到点就走，不再死等）
///   · 脚本里 `Promise.all` 的多个请求真的并发（以前是排队的）
///   · 某个 host 堵死不会再拖住其它脚本
struct HttpBox {
    seq: std::sync::atomic::AtomicU32,
    /// 还在路上的请求数：pump 靠它决定「要不要早点下一拍」
    inflight: std::sync::atomic::AtomicU32,
    /// id → (发起它的脚本线程, 结果 JSON)。
    ///
    /// **必须带 owner**：收件箱是全进程共用的，而 `__lx_poll` 是每个脚本线程
    /// 各调各的。不带 owner 就会有「A 发的请求被 B 收走」——B 的 waiters 里
    /// 没有这个 id，结果被丢掉，A 就一直等到超时。表现是最随机的取链失败。
    done: std::sync::Mutex<HashMap<u32, (u32, String)>>,
}

fn http_box() -> &'static HttpBox {
    static B: std::sync::OnceLock<HttpBox> = std::sync::OnceLock::new();
    B.get_or_init(|| HttpBox {
        seq: std::sync::atomic::AtomicU32::new(1),
        inflight: std::sync::atomic::AtomicU32::new(0),
        done: std::sync::Mutex::new(HashMap::new()),
    })
}

/// 发起一个请求，立刻返回 id（不阻塞 JS）。
fn http_begin(req: String, jar: HashMap<String, String>, log: LogFn, owner: u32) -> u32 {
    let b = http_box();
    let id = b.seq.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    b.inflight.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let spawned = std::thread::Builder::new()
        .name("shuyin-http".into())
        .spawn(move || {
            let out = http_bridge(&req, &jar, &log);
            if let Ok(mut g) = http_box().done.lock() {
                // 兜底水位：JS 侧如果连结果都不要了（整个上下文被丢弃），
                // 这里不能无限涨。取走是 `http_poll` 的事，涨到这个数就整清。
                if g.len() > 2_048 {
                    g.clear();
                }
                g.insert(id, (owner, out));
            }
            http_box().inflight.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        });
    // 线程起不来也要给 JS 一个结果，否则这个 promise 永远悬着、把整轮预算耗干
    if let Err(e) = spawned {
        b.inflight.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        if let Ok(mut g) = b.done.lock() {
            g.insert(
                id,
                (owner, serde_json::json!({ "error": format!("请求线程起不来: {e}") }).to_string()),
            );
        }
    }
    id
}

/// 取走**这个脚本线程**已完成的结果：`[[id, json], ...]`（没有就是 `[]`）。
fn http_poll(owner: u32) -> String {
    let b = http_box();
    let mut out: Vec<(u32, String)> = Vec::new();
    if let Ok(mut g) = b.done.lock() {
        if g.is_empty() {
            return "[]".into();
        }
        // 别人的结果留着：每个脚本线程只收自己发出去的那些
        let mine: Vec<u32> = g.iter().filter(|(_, (o, _))| *o == owner).map(|(k, _)| *k).collect();
        for k in mine {
            if let Some((_, v)) = g.remove(&k) {
                out.push((k, v));
            }
        }
    }
    serde_json::to_string(&out).unwrap_or_else(|_| "[]".into())
}

fn http_bridge(req: &str, jar: &HashMap<String, String>, log: &LogFn) -> String {
    #[derive(serde::Deserialize)]
    struct Req {
        url: String,
        #[serde(default)]
        options: Opts,
    }
    #[derive(serde::Deserialize, Default)]
    struct Opts {
        #[serde(default)]
        method: Option<String>,
        #[serde(default)]
        headers: HashMap<String, String>,
        #[serde(default)]
        body: Option<String>,
        #[serde(default)]
        timeout: Option<u64>,
    }

    let req: Req = match serde_json::from_str(req) {
        Ok(v) => v,
        Err(e) => return serde_json::json!({ "error": format!("请求参数不合法: {e}") }).to_string(),
    };
    let method = req.options.method.unwrap_or_else(|| "GET".into()).to_uppercase();
    /*
     * 单请求上限 5 秒（2026-12-05 从 10 秒收紧）。
     *
     * 正常取链接口 1~3 秒就回；等满 10 秒的，几乎都是「这个域名根本连不通」
     * （日志里成片 `Connect error: connection timed out`）。一个 `musicUrl`
     * 脚本内部常串 4~5 个请求，单请求 10 秒意味着一个接口就要烧掉整轮预算，
     * 于是「降档」和「换下一个源」全都没机会跑。
     *
     * 5 秒砍掉的是彻底连不通的那些，把省下的时间让给真正能出链的档位。
     * 脚本传什么值都夹在这个区间里（有些脚本写 30000/60000）。
     */
    let timeout = Duration::from_millis(req.options.timeout.unwrap_or(5_000).clamp(1_000, 5_000));

    let host = {
        let rest = req.url.split("://").nth(1).unwrap_or("");
        rest.split(['/', '?']).next().unwrap_or("").split(':').next().unwrap_or("")
    };
    let mut headers = req.options.headers.clone();
    if let Some(p) = platform_of_host(host) {
        if let Some(login) = jar.get(p).filter(|s| !s.is_empty()) {
            let key = headers
                .keys()
                .find(|k| k.eq_ignore_ascii_case("cookie"))
                .cloned()
                .unwrap_or_else(|| "Cookie".into());
            let merged = merge_cookie(headers.get(&key).cloned().unwrap_or_default().as_str(), login);
            headers.insert(key, merged);
        }
    }

    /*
     * **复用全应用那一个 agent**（2026-12-04）。
     *
     * 以前这里每个请求都 `AgentBuilder::new()` 新建一个：每次都要
     * `TlsConnector::new()`，连接池也从零开始——脚本一个 musicUrl 打 4~5 个
     * 接口就是 4~5 次完整 TLS 握手。桌面端看不出差别，iOS 上却是
     * 「前端 WebView 1 秒取到、原生 5 条脚本全超时」的最大变量。
     *
     * `net::agent()` 是搜索/歌单/封面/下载一直在用的那条通道（iOS 上可用，
     * 否则整个 App 都是残的），TLS 后端、UA、重定向策略都是现成验过的。
     * 换成它等于把「脚本取链」和「其它所有出网」放在同一条通道上，
     * 出问题就一起出问题，不会再有两套行为。
     */
    let mut r = crate::net::agent().request(&method, &req.url);
    for (k, v) in &headers {
        // 这两个由 ureq 自己算：手写会和服务端压缩/长度对不上
        if k.eq_ignore_ascii_case("host") || k.eq_ignore_ascii_case("content-length") {
            continue;
        }
        r = r.set(k, v);
    }
    r = r.timeout(timeout);
    /*
     * 计时从**发起之前**开始。
     *
     * 以前这行写在 `r.call()` 之后，于是 `t0.elapsed()` 恒等于 0——日志里
     * 满屏「srchost http xxx 0ms 失败」，看着像瞬间失败，实际是等满了超时。
     * 2026-12-05 排查「锁屏切歌成功率极低」时被这个假数字带偏过一次。
     */
    let t0 = Instant::now();
    let resp = match req.options.body.as_deref() {
        Some(b) => r.send_string(b),
        None => r.call(),
    };

    let resp = match resp {
        Ok(v) => {
            /* 拿到完整应答 = 网络活着的铁证（4xx/5xx 也算），见 HTTP_OK_AT */
            HTTP_OK_AT.store(wall_ms(), std::sync::atomic::Ordering::SeqCst);
            v
        }
        // 4xx/5xx 也是「正常响应」：脚本要读 body 里的 error_code
        Err(ureq::Error::Status(_, v)) => {
            HTTP_OK_AT.store(wall_ms(), std::sync::atomic::Ordering::SeqCst);
            v
        }
        Err(e) => {
            /*
             * 失败必须留痕：带上 host 和耗时。
             * 2026-12-04 那轮的日志里只有「取链超时」，到底是被墙、TLS 挂了、
             * 还是 DNS 卡住，一概看不出来。
             */
            let ms = t0.elapsed().as_millis();
            log(&format!("srchost http {host} {ms}ms 失败: {e}"));
            /* 设备级网络故障留痕：DNS 解析不了 / TCP 连不上，给 relay_fail
             * 的「断网判定」当第二证据（见 NET_STORM_AT 的注释）。 */
            let es = e.to_string();
            if device_net_dead(&es) {
                NET_STORM_AT.store(wall_ms(), std::sync::atomic::Ordering::SeqCst);
            }
            return serde_json::json!({ "error": format!("网络请求失败: {e}") }).to_string();
        }
    };
    let status = resp.status();
    let mut hmap = serde_json::Map::new();
    for name in resp.headers_names() {
        if let Some(v) = resp.header(&name) {
            hmap.insert(name.to_ascii_lowercase(), serde_json::Value::String(v.to_string()));
        }
    }
    // 脚本要的是**原始字符串 body**（自己 JSON.parse），这里不解析
    let body = match resp.into_string() {
        Ok(b) => b,
        Err(e) => {
            log(&format!("srchost http {host} 读响应失败: {e}"));
            String::new()
        }
    };
    serde_json::json!({
        "response": { "statusCode": status, "headers": hmap, "body": body }
    })
    .to_string()
}

/* ------------------------------------------------------------------ */
/* JS 垫片                                                              */
/* ------------------------------------------------------------------ */

fn install_host(
    ctx: &Ctx<'_>,
    jar: Rc<RefCell<HashMap<String, String>>>,
    log: &LogFn,
    owner: u32,
) -> Result<(), String> {
    // 发起：只登记 + 起线程，立刻返回 id（同步版会把整条 QuickJS 线程卡在 read 上）
    let cb = jar.clone();
    let lg = log.clone();
    let begin = Function::new(ctx.clone(), move |req: String| -> i32 {
        let jar = cb.borrow().clone();
        http_begin(req, jar, lg.clone(), owner) as i32
    })
    .map_err(|e| format!("注册 http 桥失败: {e}"))?;
    ctx.globals()
        .set("__lx_begin", begin)
        .map_err(|e| format!("挂 http 桥失败: {e}"))?;
    // 收割：把所有已完成的请求一次性取走，交给 JS 侧 resolve promise
    let poll = Function::new(ctx.clone(), move || -> String { http_poll(owner) })
        .map_err(|e| format!("注册 http 收割失败: {e}"))?;
    ctx.globals()
        .set("__lx_poll", poll)
        .map_err(|e| format!("挂 http 收割失败: {e}"))?;
    ctx.eval::<(), _>(HOST_SHIM.as_bytes())
        .map_err(|e| format!("宿主垫片执行失败: {}", js_err(ctx, e)))
}

/// 宿主垫片：洛雪 `lx` API + QuickJS 缺的 Web API。
///
/// 这份代码必须能在**没有 DOM、没有 fetch、没有 btoa** 的 QuickJS 里跑，
/// 所以全部自己实现，不依赖任何运行时。
const HOST_SHIM: &str = r#"
(function () {
  var handlers = [];
  globalThis.__lx_handlers = handlers;
  globalThis.__lx_state = { done: true, value: '', error: '', timedout: false, cancelled: false };
  globalThis.__lx_inited = null;
  globalThis.__lx_logs = [];
  globalThis.self = globalThis;

  function fmtArgs(a) {
    var out = [];
    for (var i = 0; i < a.length; i++) {
      var v = a[i];
      if (typeof v === 'string') out.push(v);
      else if (v instanceof Error) out.push(v.message || String(v));
      else { try { out.push(JSON.stringify(v)) } catch (e) { out.push(String(v)) } }
    }
    return out.join(' ');
  }
  function pushLog(text) {
    var logs = globalThis.__lx_logs;
    logs.push(String(text));
    if (logs.length > 200) logs.splice(0, logs.length - 200);
  }

  var con = {};
  ['log', 'info', 'warn', 'error', 'debug', 'trace', 'group', 'groupCollapsed', 'table', 'dir']
    .forEach(function (k) { con[k] = function () { pushLog(fmtArgs(arguments)) } });
  ['groupEnd', 'time', 'timeEnd', 'timeLog', 'count', 'assert']
    .forEach(function (k) { con[k] = function () {} });
  globalThis.console = con;

  /* ---- 定时器（宿主线程每拍调一次 __lx_tick） ---- */
  var timers = [], tid = 1;
  function addTimer(fn, ms, args, every) {
    var id = tid++;
    timers.push({ id: id, due: Date.now() + (ms || 0), fn: fn, args: args, every: every || 0 });
    return id;
  }
  globalThis.setTimeout = function (fn, ms) {
    return addTimer(fn, ms, Array.prototype.slice.call(arguments, 2), 0);
  };
  globalThis.setInterval = function (fn, ms) {
    return addTimer(fn, ms || 1, Array.prototype.slice.call(arguments, 2), ms || 1);
  };
  globalThis.clearTimeout = globalThis.clearInterval = function (id) {
    timers = timers.filter(function (t) { return t.id !== id });
  };
  globalThis.__lx_tick = function () {
    var now = Date.now(), due = [];
    timers = timers.filter(function (t) {
      if (t.due <= now) { due.push(t); return t.every > 0 }
      return true;
    });
    for (var i = 0; i < due.length; i++) {
      var t = due[i];
      if (t.every > 0) t.due = now + t.every;
      try { t.fn.apply(null, t.args) } catch (e) { con.error(e) }
    }
    return timers.length;
  };

  /* ---- base64 ---- */
  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  globalThis.btoa = function (s) {
    s = String(s);
    var out = '';
    for (var i = 0; i < s.length; i += 3) {
      var a = s.charCodeAt(i) & 255;
      var hasB = i + 1 < s.length, hasC = i + 2 < s.length;
      var b = hasB ? (s.charCodeAt(i + 1) & 255) : 0;
      var c = hasC ? (s.charCodeAt(i + 2) & 255) : 0;
      out += B64.charAt(a >> 2);
      out += B64.charAt(((a & 3) << 4) | (b >> 4));
      out += hasB ? B64.charAt(((b & 15) << 2) | (c >> 6)) : '=';
      out += hasC ? B64.charAt(c & 63) : '=';
    }
    return out;
  };
  globalThis.atob = function (s) {
    s = String(s).replace(/[^A-Za-z0-9+/=]/g, '');
    var out = '';
    for (var i = 0; i < s.length; i += 4) {
      var c2 = s.charAt(i + 2), c3 = s.charAt(i + 3);
      var n = (B64.indexOf(s.charAt(i)) << 18) |
              (B64.indexOf(s.charAt(i + 1)) << 12) |
              ((c2 === '=' ? 0 : B64.indexOf(c2)) << 6) |
              (c3 === '=' ? 0 : B64.indexOf(c3));
      out += String.fromCharCode((n >> 16) & 255);
      if (c2 !== '=') out += String.fromCharCode((n >> 8) & 255);
      if (c3 !== '=') out += String.fromCharCode(n & 255);
    }
    return out;
  };

  /* ---- UTF-8 ---- */
  function utf8Bytes(s) {
    var out = [];
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        var d = s.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
          i++;
        }
      }
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return out;
  }
  function utf8String(bytes) {
    var out = '', i = 0;
    while (i < bytes.length) {
      var b = bytes[i++];
      if (b < 0x80) out += String.fromCharCode(b);
      else if (b >= 0xc0 && b < 0xe0) {
        out += String.fromCharCode(((b & 31) << 6) | (bytes[i++] & 63));
      } else if (b >= 0xe0 && b < 0xf0) {
        out += String.fromCharCode(((b & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63));
      } else {
        var cp = ((b & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
        cp -= 0x10000;
        out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023));
      }
    }
    return out;
  }
  globalThis.TextEncoder = function () { this.encoding = 'utf-8' };
  globalThis.TextEncoder.prototype.encode = function (s) { return new Uint8Array(utf8Bytes(String(s))) };
  globalThis.TextDecoder = function () { this.encoding = 'utf-8' };
  globalThis.TextDecoder.prototype.decode = function (buf) {
    if (!buf) return '';
    var a = (buf instanceof Uint8Array) ? buf : new Uint8Array(buf.buffer || buf);
    return utf8String(a);
  };

  /* ---- crypto.getRandomValues ---- */
  if (!globalThis.crypto) globalThis.crypto = {};
  if (!globalThis.crypto.getRandomValues) {
    globalThis.crypto.getRandomValues = function (arr) {
      for (var i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
      return arr;
    };
  }

  /* ---- URLSearchParams / URL（脚本解析域名、拼接参数用） ---- */
  function searchToMap(s) {
    var m = [];
    s = String(s || '').replace(/^\?/, '');
    if (!s) return m;
    s.split('&').forEach(function (kv) {
      if (!kv) return;
      var i = kv.indexOf('=');
      var k = i < 0 ? kv : kv.slice(0, i);
      var v = i < 0 ? '' : kv.slice(i + 1);
      m.push([decodeURIComponent(k.replace(/\+/g, ' ')), decodeURIComponent(v.replace(/\+/g, ' '))]);
    });
    return m;
  }
  function URLSearchParams(init) {
    this._list = [];
    if (typeof init === 'string') this._list = searchToMap(init);
    else if (init && typeof init === 'object' && init._list) this._list = init._list.slice();
  }
  URLSearchParams.prototype.get = function (k) {
    for (var i = 0; i < this._list.length; i++) if (this._list[i][0] === k) return this._list[i][1];
    return null;
  };
  URLSearchParams.prototype.getAll = function (k) {
    var out = [];
    for (var i = 0; i < this._list.length; i++) if (this._list[i][0] === k) out.push(this._list[i][1]);
    return out;
  };
  URLSearchParams.prototype.has = function (k) { return this.get(k) !== null };
  URLSearchParams.prototype.set = function (k, v) {
    for (var i = 0; i < this._list.length; i++) if (this._list[i][0] === k) { this._list[i][1] = String(v); return }
    this._list.push([k, String(v)]);
  };
  URLSearchParams.prototype.append = function (k, v) { this._list.push([k, String(v)]) };
  URLSearchParams.prototype.toString = function () {
    return this._list.map(function (p) {
      return encodeURIComponent(p[0]) + '=' + encodeURIComponent(p[1]);
    }).join('&');
  };
  globalThis.URLSearchParams = URLSearchParams;

  globalThis.URL = function (u, base) {
    var s = String(u);
    if (base && !/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
      var b = String(base).replace(/\/[^/]*$/, '/');
      s = b + s.replace(/^\//, '');
    }
    var m = /^([a-z][a-z0-9+.-]*:)\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(s);
    if (!m) throw new TypeError('Invalid URL: ' + s);
    this.protocol = m[1];
    this.hash = m[5] || '';
    var auth = m[2] || '';
    var at = auth.lastIndexOf('@');
    if (at >= 0) auth = auth.slice(at + 1);
    var hp = auth.split(':');
    this.hostname = hp[0] || '';
    this.port = hp[1] || '';
    this.host = this.port ? this.hostname + ':' + this.port : this.hostname;
    this.pathname = m[3] || '/';
    this.search = m[4] || '';
    this.searchParams = new URLSearchParams(this.search);
    this.origin = this.protocol + '//' + this.host;
    this.href = s;
  };
  globalThis.URL.prototype.toString = function () { return this.href };

  /* ---- 洛雪宿主 API ---- */
  /*
   * `lx.request` 是**异步**的（2026-12-04）。
   *
   * 之前是同步实现：请求在 C 侧阻塞跑完才返回，脚本 await 一下整条 QuickJS
   * 线程就停了，`resolve_in` 的 deadline 也打断不了。iOS 上每个请求动辄卡满
   * 超时，一条脚本 4~5 个请求就是两分钟。
   *
   * 现在：`__lx_begin` 只登记请求、立刻返回 id；pump 循环每拍调
   * `__lx_harvest()` 把已完成的 resolve 掉。两种调用风格都支持：
   *   lx.request(url, opts, cb)   → cb(err, resp)
   *   await lx.request(url, opts) → resp
   * （同步实现时 promise 风格其实拿不到东西，返回值是 undefined。）
   */
  var waiters = {};
  globalThis.lx = {
    EVENT_NAMES: { request: 'request', inited: 'inited', updateAlert: 'updateAlert' },
    env: { lang: 'zh_cn', version: '2.9.1' },
    version: '2.9.1',
    currentScriptInfo: { name: '', description: '', version: '', author: '', homepage: '', rawScript: '' },
    on: function (name, fn) {
      if (name === 'request' && typeof fn === 'function') handlers.push(fn);
    },
    send: function (name, data) {
      if (name === 'inited') globalThis.__lx_inited = data;
    },
    request: function (url, opts, cb) {
      if (typeof opts === 'function') { cb = opts; opts = {} }
      var o = opts || {};
      var useCb = typeof cb === 'function';
      var p = new Promise(function (resolve, reject) {
        var id;
        try {
          id = globalThis.__lx_begin(JSON.stringify({
            url: String(url),
            options: { method: o.method || 'GET', headers: o.headers || {}, body: o.body, timeout: o.timeout }
          }));
        } catch (e) {
          reject(new Error((e && e.message) || String(e)));
          return;
        }
        waiters[id] = function (out) {
          /* 两种风格拿到的东西必须一样：都是 response 本身（不是外层信封） */
          if (out && out.error) reject(new Error(out.error));
          else resolve(out && out.response);
        };
      });
      if (useCb) {
        p.then(
          function (r) { cb(null, r) },
          function (e) { cb(e, null) }
        );
        return;
      }
      return p;
    },
    utils: { crypto: {}, buffer: {} }
  };

  /* lx.utils：md5 / aesEncrypt / buffer 是脚本取链签名的必备能力。
     早先是空对象，用到它们的脚本直接 TypeError（杰翔的网易 eapi 就挂在上面）。 */
/* 开头的分号不能省：上一句若以 } 结尾，紧跟 ( 会被解析成函数调用表达式
   —— 真机上就是 `{(intermediate value)(intermediate value)}` 加载失败。 */
;(function (lx) {
  'use strict'

  /* ---------------- buffer ---------------- */

  function toBytes(v, enc) {
    if (v == null) return new Uint8Array(0)
    if (typeof v === 'string') {
      if (enc === 'base64') return b64dec(v)
      if (enc === 'hex') {
        var n = v.length >> 1, out = new Uint8Array(n)
        for (var i = 0; i < n; i++) out[i] = parseInt(v.substr(i * 2, 2), 16)
        return out
      }
      return utf8enc(v)
    }
    if (v instanceof ArrayBuffer) return new Uint8Array(v)
    if (v && v.buffer instanceof ArrayBuffer) return new Uint8Array(v.buffer, v.byteOffset || 0, v.byteLength)
    if (Object.prototype.toString.call(v) === '[object Array]') return new Uint8Array(v)
    return new Uint8Array(0)
  }

  function utf8enc(s) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s)
    var out = [], i, c
    for (i = 0; i < s.length; i++) {
      c = s.charCodeAt(i)
      if (c < 0x80) out.push(c)
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63))
      else if (c >= 0xd800 && c <= 0xdbff) {
        var c2 = s.charCodeAt(++i)
        var cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00)
        out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63))
      } else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
    }
    return new Uint8Array(out)
  }

  function utf8dec(b) {
    if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(b)
    var s = '', i = 0, c
    while (i < b.length) {
      c = b[i++]
      if (c < 0x80) s += String.fromCharCode(c)
      else if (c < 0xe0) s += String.fromCharCode(((c & 31) << 6) | (b[i++] & 63))
      else if (c < 0xf0) s += String.fromCharCode(((c & 15) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63))
      else {
        var cp = ((c & 7) << 18) | ((b[i++] & 63) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63)
        cp -= 0x10000
        s += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023))
      }
    }
    return s
  }

  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

  function b64enc(b) {
    var s = '', i
    for (i = 0; i + 2 < b.length; i += 3) {
      var n = (b[i] << 16) | (b[i + 1] << 8) | b[i + 2]
      s += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63]
    }
    var rest = b.length - i
    if (rest === 1) {
      var n1 = b[i] << 16
      s += B64[(n1 >> 18) & 63] + B64[(n1 >> 12) & 63] + '=='
    } else if (rest === 2) {
      var n2 = (b[i] << 16) | (b[i + 1] << 8)
      s += B64[(n2 >> 18) & 63] + B64[(n2 >> 12) & 63] + B64[(n2 >> 6) & 63] + '='
    }
    return s
  }

  function b64dec(str) {
    var clean = String(str).replace(/[^A-Za-z0-9+/=]/g, '')
    var out = [], i, buf = 0, bits = 0
    for (i = 0; i < clean.length; i++) {
      var ch = clean.charAt(i)
      if (ch === '=') break
      var v = B64.indexOf(ch)
      if (v < 0) continue
      buf = (buf << 6) | v
      bits += 6
      if (bits >= 8) {
        bits -= 8
        out.push((buf >> bits) & 0xff)
      }
    }
    return new Uint8Array(out)
  }

  function hexenc(b) {
    var s = '', i
    for (i = 0; i < b.length; i++) s += (b[i] < 16 ? '0' : '') + b[i].toString(16)
    return s
  }

  function bufToString(buf, enc) {
    var b = toBytes(buf)
    if (enc === 'base64') return b64enc(b)
    if (enc === 'hex') return hexenc(b)
    return utf8dec(b)
  }

  /* ---------------- md5 ---------------- */

  var MD5_S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21]
  var MD5_K = (function () {
    var k = [], i
    for (i = 0; i < 64; i++) k[i] = (Math.abs(Math.sin(i + 1)) * 4294967296) | 0
    return k
  })()

  function md5(str) {
    var b = typeof str === 'string' ? utf8enc(str) : toBytes(str)
    var len = b.length
    var withPad = new Uint8Array((((len + 8) >> 6) + 1) << 6)
    withPad.set(b)
    withPad[len] = 0x80
    var bitLen = len * 8
    withPad[withPad.length - 8] = bitLen & 0xff
    withPad[withPad.length - 7] = (bitLen >>> 8) & 0xff
    withPad[withPad.length - 6] = (bitLen >>> 16) & 0xff
    withPad[withPad.length - 5] = (bitLen >>> 24) & 0xff

    var a0 = 0x67452301, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476
    var m = new Int32Array(16), i, j

    for (i = 0; i < withPad.length; i += 64) {
      for (j = 0; j < 16; j++) {
        m[j] = withPad[i + j * 4] | (withPad[i + j * 4 + 1] << 8) |
          (withPad[i + j * 4 + 2] << 16) | (withPad[i + j * 4 + 3] << 24)
      }
      var a = a0, bb = b0, c = c0, d = d0
      for (j = 0; j < 64; j++) {
        var f, g
        if (j < 16) { f = (bb & c) | (~bb & d); g = j }
        else if (j < 32) { f = (d & bb) | (~d & c); g = (5 * j + 1) & 15 }
        else if (j < 48) { f = bb ^ c ^ d; g = (3 * j + 5) & 15 }
        else { f = c ^ (bb | ~d); g = (7 * j) & 15 }
        var tmp = d
        d = c
        c = bb
        var sum = (a + f + MD5_K[j] + m[g]) | 0
        bb = (bb + ((sum << MD5_S[j]) | (sum >>> (32 - MD5_S[j])))) | 0
        a = tmp
      }
      a0 = (a0 + a) | 0
      b0 = (b0 + bb) | 0
      c0 = (c0 + c) | 0
      d0 = (d0 + d) | 0
    }

    function w(x) {
      var s = ''
      for (var q = 0; q < 4; q++) s += ((x >>> (q * 8)) & 0xff).toString(16).padStart(2, '0')
      return s
    }
    return w(a0) + w(b0) + w(c0) + w(d0)
  }

  /* ---------------- AES ---------------- */

  var SBOX = [
    0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
    0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
    0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
    0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
    0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
    0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
    0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
    0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
    0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
    0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
    0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
    0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
    0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
    0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
    0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
    0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16
  ]
  var RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36]

  function xtime(x) { return ((x << 1) ^ ((x & 0x80) ? 0x1b : 0)) & 0xff }

  function expandKey(key) {
    var nk = key.length >> 2
    var nr = nk + 6
    var w = new Array(4 * (nr + 1))
    var i, t
    for (i = 0; i < nk; i++) {
      w[i] = [key[i * 4], key[i * 4 + 1], key[i * 4 + 2], key[i * 4 + 3]]
    }
    for (i = nk; i < 4 * (nr + 1); i++) {
      t = w[i - 1].slice()
      if (i % nk === 0) {
        t.push(t.shift())
        t[0] = SBOX[t[0]]; t[1] = SBOX[t[1]]; t[2] = SBOX[t[2]]; t[3] = SBOX[t[3]]
        t[0] ^= RCON[(i / nk) - 1]
      } else if (nk > 6 && i % nk === 4) {
        t[0] = SBOX[t[0]]; t[1] = SBOX[t[1]]; t[2] = SBOX[t[2]]; t[3] = SBOX[t[3]]
      }
      w[i] = [w[i - nk][0] ^ t[0], w[i - nk][1] ^ t[1], w[i - nk][2] ^ t[2], w[i - nk][3] ^ t[3]]
    }
    return { w: w, nr: nr }
  }

  function encryptBlock(inp, out, off, ks) {
    var s = [inp[off], inp[off + 1], inp[off + 2], inp[off + 3],
      inp[off + 4], inp[off + 5], inp[off + 6], inp[off + 7],
      inp[off + 8], inp[off + 9], inp[off + 10], inp[off + 11],
      inp[off + 12], inp[off + 13], inp[off + 14], inp[off + 15]]
    var w = ks.w, nr = ks.nr, r, i
    for (i = 0; i < 4; i++) for (var j = 0; j < 4; j++) s[i * 4 + j] ^= w[i][j]
    for (r = 1; r <= nr; r++) {
      for (i = 0; i < 16; i++) s[i] = SBOX[s[i]]
      var t = s.slice()
      /* ShiftRows：第 r 行左移 r 字节。这里 s 是列主序（s[列*4+行]），
         所以 s[c*4+r] = old[((c+r)%4)*4 + r] —— 位移发生在列下标上 */
      for (i = 0; i < 4; i++) {
        for (j = 0; j < 4; j++) s[i * 4 + j] = t[((i + j) % 4) * 4 + j]
      }
      if (r !== nr) {
        for (i = 0; i < 4; i++) {
          var a0 = s[i * 4], a1 = s[i * 4 + 1], a2 = s[i * 4 + 2], a3 = s[i * 4 + 3]
          s[i * 4] = xtime(a0) ^ xtime(a1) ^ a1 ^ a2 ^ a3
          s[i * 4 + 1] = a0 ^ xtime(a1) ^ xtime(a2) ^ a2 ^ a3
          s[i * 4 + 2] = a0 ^ a1 ^ xtime(a2) ^ xtime(a3) ^ a3
          s[i * 4 + 3] = xtime(a0) ^ a0 ^ a1 ^ a2 ^ xtime(a3)
        }
      }
      for (i = 0; i < 4; i++) for (j = 0; j < 4; j++) s[i * 4 + j] ^= w[r * 4 + i][j]
    }
    for (i = 0; i < 16; i++) out[off + i] = s[i]
  }

  /**
   * mode 形如 'aes-128-ecb' / 'aes-256-cbc'，也接受裸的 'ecb'/'cbc'
   * （部分脚本按 lx 老版本约定只传 'ecb'，密钥长度自己决定轮数）。
   */
  function aesEncrypt(data, mode, key, iv) {
    var m = String(mode || 'aes-128-cbc').toLowerCase()
    var useCbc = m.indexOf('cbc') >= 0
    var kb = toBytes(key)
    /* 密钥长度交给实际字节数决定：128/192/256 都能对上 */
    if (kb.length !== 16 && kb.length !== 24 && kb.length !== 32) {
      var want = 16
      var mm = m.match(/aes-([0-9]+)/)
      if (mm) want = parseInt(mm[1], 10) / 8
      kb = kb.slice(0, want)
      while (kb.length < want) kb = new Uint8Array([].slice.call(kb).concat([0]))
    }
    var ks = expandKey(kb)
    var input = toBytes(data)
    /* PKCS7：与 node crypto / lx 官方行为一致 */
    var pad = 16 - (input.length % 16)
    var buf = new Uint8Array(input.length + pad)
    buf.set(input)
    for (var p = 0; p < pad; p++) buf[input.length + p] = pad

    var out = new Uint8Array(buf.length)
    var prev = iv ? toBytes(iv) : new Uint8Array(16)
    for (var i = 0; i < buf.length; i += 16) {
      if (useCbc) {
        for (var k = 0; k < 16; k++) buf[i + k] ^= prev[k]
      }
      encryptBlock(buf, out, i, ks)
      if (useCbc) prev = out.slice(i, i + 16)
    }
    return out.buffer
  }

  function randomBytes(n) {
    var b = new Uint8Array(n)
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(b)
    else for (var i = 0; i < n; i++) b[i] = Math.floor(Math.random() * 256)
    return b.buffer
  }

  lx.utils = lx.utils || {}
  lx.utils.buffer = {
    from: function (v, enc) { return toBytes(v, enc) },
    bufToString: bufToString,
    concat: function () {
      var total = 0, i, arr = []
      for (i = 0; i < arguments.length; i++) { var b = toBytes(arguments[i]); arr.push(b); total += b.length }
      var out = new Uint8Array(total), off = 0
      for (i = 0; i < arr.length; i++) { out.set(arr[i], off); off += arr[i].length }
      return out
    }
  }
  lx.utils.crypto = {
    md5: md5,
    aesEncrypt: aesEncrypt,
    randomBytes: randomBytes
  }
})((typeof self !== 'undefined' ? self : globalThis).lx)


  /* pump 每拍调一次：把已完成的请求交给对应的 promise */
  globalThis.__lx_harvest = function () {
    var raw;
    try { raw = globalThis.__lx_poll() } catch (e) { return 0 }
    if (!raw || raw === '[]') return 0;
    var done;
    try { done = JSON.parse(raw) } catch (e) { return 0 }
    if (!done || !done.length) return 0;
    for (var i = 0; i < done.length; i++) {
      var w = waiters[done[i][0]];
      if (!w) continue;
      delete waiters[done[i][0]];
      /* 收到的是一段 JSON **文本**（跨线程传的就是字符串），得自己解析：
         少这一步 script 里拿到的是字符串，`resp.response` 永远是 undefined */
      var val;
      try {
        val = JSON.parse(done[i][1]);
      } catch (e) {
        val = { error: '响应解析失败: ' + ((e && e.message) || String(e)) };
      }
      try { w(val) } catch (e) { con.error(e) }
    }
    return done.length;
  };

  /* 宿主调用入口：跑处理器，结果写回 __lx_state */
  globalThis.__lx_start = function (payload) {
    /*
     * **不要清 `waiters`**（2026-12-21 实锤）。
     *
     * 以前这里写的是 `waiters = {}; // 上一轮的等待者一律作废`。
     * 可脚本顶层启动代码会在加载时先发令牌请求（星海：
     * `(async () => { ... ensureTokenFresh(); ... })()`），它的回调就挂在
     * `waiters` 里；第一条取链任务紧接着 `__lx_start`，一下把令牌请求的
     * 等待者抹掉，`tokenPromise` 永不落定。之后每首歌、每一档音质都卡在
     * `await tokenPromise` 上，直到 pump 把 12 秒预算耗光——日志里星海
     * 清一色「音质 128k: 取链超时」，却一条 HTTP 失败日志都没有。
     *
     * 请求 id 是进程内全局自增的，每个等待者只认自己的 id；超时的旧
     * Runtime 会整体重建（见 `slot_main`），不会再和新任务混在一起。
     */
    globalThis.__lx_state = { done: false, value: '', error: '', timedout: false, cancelled: false, waiters: waiters };
    var st = globalThis.__lx_state;
    try {
      if (!handlers.length) throw new Error('该音源没有注册 request 处理器');
      Promise.resolve()
        .then(function () { return handlers[0](payload) })
        .then(function (v) {
          st.value = (typeof v === 'string') ? v : (v == null ? '' : String(v));
          st.done = true;
        })
        .catch(function (e) {
          st.error = (e && e.message) || String(e);
          st.done = true;
        });
    } catch (e) {
      st.error = (e && e.message) || String(e);
      st.done = true;
    }
  };
})();
"#;

#[cfg(test)]
mod tests {
    use super::*;

    /// 冒烟：引擎能起、能求值、能跑 Promise 微任务
    #[test]
    fn engine_smoke() {
        let rt = Runtime::new().unwrap();
        let ctx = Context::full(&rt).unwrap();
        ctx.with(|ctx| {
            let v: i32 = ctx.eval("1 + 2").unwrap();
            assert_eq!(v, 3);
            ctx.eval::<(), _>("globalThis.out = ''; Promise.resolve('ok').then(v => { globalThis.out = v })")
                .unwrap();
            while ctx.execute_pending_job() {}
            let out: String = ctx.eval("globalThis.out").unwrap();
            assert_eq!(out, "ok");
        });
    }

    /// 宿主垫片：btoa/atob、TextEncoder、URLSearchParams 的往返
    #[test]
    fn shim_polyfills() {
        let rt = Runtime::new().unwrap();
        let ctx = Context::full(&rt).unwrap();
        ctx.with(|ctx| {
            ctx.eval::<(), _>(HOST_SHIM.as_bytes()).unwrap();
            // btoa/atob 只认 Latin1（与浏览器一致）：UTF-8 走 TextEncoder 再自己编
            let b64: String = ctx.eval("btoa('abc')").unwrap();
            assert_eq!(b64, "YWJj");
            let back: String = ctx.eval("atob('YWJj')").unwrap();
            assert_eq!(back, "abc");

            // TextEncoder/TextDecoder 的 UTF-8 往返
            let len: i32 = ctx.eval("new TextEncoder().encode('疏音').length").unwrap();
            assert_eq!(len, 6);
            let txt: String = ctx
                .eval("new TextDecoder().decode(new TextEncoder().encode('疏音 abc'))")
                .unwrap();
            assert_eq!(txt, "疏音 abc");

            let host: String = ctx.eval("new URL('https://y.qq.com/a?b=1').hostname").unwrap();
            assert_eq!(host, "y.qq.com");
            let param: String = ctx.eval("new URL('https://x/a?b=1&c=2').searchParams.get('c')").unwrap();
            assert_eq!(param, "2");
        });
    }

    /// `lx.utils` 必须是真实现：md5 / aesEncrypt / buffer 是脚本取链签名的必备能力。
    /// 早先是空对象，杰翔的网易 eapi 签名直接 TypeError，整脚本用不了。
    #[test]
    fn shim_lx_utils() {
        let rt = Runtime::new().unwrap();
        let ctx = Context::full(&rt).unwrap();
        ctx.with(|ctx| {
            ctx.eval::<(), _>(HOST_SHIM.as_bytes()).unwrap();

            let md5: String = ctx.eval("lx.utils.crypto.md5('abc')").unwrap();
            assert_eq!(md5, "900150983cd24fb0d6963f7d28e17f72");

            // buffer 往返 + 编码
            let hex: String = ctx
                .eval("lx.utils.buffer.bufToString(lx.utils.buffer.from('疏音','utf-8'),'hex')")
                .unwrap();
            assert_eq!(hex, "e7968fe99fb3");
            let back: String = ctx
                .eval("lx.utils.buffer.bufToString(lx.utils.buffer.from(lx.utils.buffer.from('疏音','utf-8'),'utf-8'),'utf-8')")
                .unwrap();
            assert_eq!(back, "疏音");

            // AES-128-ECB（PKCS7），与 node crypto 同参数结果一致
            let ecb: String = ctx
                .eval(
                    r#"(function(){
                      var k = new Uint8Array(16);
                      var e = new Uint8Array(lx.utils.crypto.aesEncrypt(lx.utils.buffer.from('hello','utf-8'), 'aes-128-ecb', k, ''));
                      return lx.utils.buffer.bufToString(e, 'hex');
                    })()"#,
                )
                .unwrap();
            assert_eq!(ecb, "9834ed518cbc8fbe9af3c6ecb75eb8c0");

            // AES-128-CBC 带 IV
            let cbc: String = ctx
                .eval(
                    r#"(function(){
                      var k = new Uint8Array(16), iv = new Uint8Array(16);
                      for (var i = 0; i < 16; i++) iv[i] = 3;
                      var e = new Uint8Array(lx.utils.crypto.aesEncrypt(lx.utils.buffer.from('hello','utf-8'), 'aes-128-cbc', k, iv));
                      return lx.utils.buffer.bufToString(e, 'hex');
                    })()"#,
                )
                .unwrap();
            assert_eq!(cbc, "152ce6c48f1c5c4589bbc9bd4b65ca47");

            // console 的分组/计时方法必须存在：有的脚本开头就 console.group
            let ok: bool = ctx.eval("typeof console.group === 'function' && typeof console.table === 'function' && typeof console.groupEnd === 'function'").unwrap();
            assert!(ok);
        });
    }

    /// 用「假音源脚本」跑完整链路：inited → request handler → lx.request（拦住不出网）
    #[test]
    fn fake_script_resolves() {
        let shim_script = r#"
          lx.on('request', function (payload) {
            if (payload.action !== 'musicUrl') return ''
            return Promise.resolve('https://example.com/' + payload.info.musicInfo.songmid + '.' + payload.info.type + '.mp3')
          })
          lx.send('inited', { sources: { tx: { name: '假源', qualitys: ['128k', '320k', 'flac'] } } })
        "#;
        let src = ChainSource { name: "假源".into(), code: shim_script.into() };

        let host = ScriptHost::new();
        let raw = serde_json::json!({ "songmid": "abc123" });
        let url = host
            .resolve(std::slice::from_ref(&src), "tx", "flac", &raw, &HashMap::new(), 5_000)
            .unwrap();
        assert_eq!(url, "https://example.com/abc123.flac.mp3");

        /*
         * 请求档脚本没声明：阶梯是 [请求档, …声明支持的低档…]。
         * 第一档仍会照试（和前端 qualitiesToTry 一致：脚本可能只是没在 inited
         * 里写全），失败才退档。这里假源来者不拒，所以拿到的还是 master。
         * 真正验证「退档」的是下面那条不声明档位的脚本。
         */
        let url2 = host
            .resolve(std::slice::from_ref(&src), "tx", "master", &raw, &HashMap::new(), 5_000)
            .unwrap();
        assert_eq!(url2, "https://example.com/abc123.master.mp3");

        // 脚本没声明的平台 → 直接失败
        assert!(host
            .resolve(std::slice::from_ref(&src), "wy", "320k", &raw, &HashMap::new(), 3_000)
            .is_err());

        /*
         * 被探活判死的那条地址要能排除掉。
         *
         * 2026-12-09 的日志里 33 次失败是「直链返回的不是音频（text/html）」：
         * 网易那条免登录直链对会员歌只回一页 HTML，而重试时如果不排除它，
         * 拿回来的还是同一条，白白再撞一次墙。
         *
         * 这个假源只有一条地址，排除之后就该一个都拿不到（`Err`）。
         */
        let deny = vec!["https://example.com/abc123.flac.mp3".to_string()];
        assert!(host
            .resolve_excluding(
                std::slice::from_ref(&src),
                "tx",
                "flac",
                &raw,
                &HashMap::new(),
                3_000,
                &deny,
            )
            .is_err());
    }

    /// 异步 HTTP 桥：promise 风格和回调风格都要能拿到响应。
    ///
    /// 这条测试盯的是 2026-12-04 那次改造的核心——把 `lx.request` 从同步阻塞
    /// 换成「登记 + 收割」。改错了的典型症状是：脚本里 `await lx.request(...)`
    /// 永远等不到（promise 悬着），日志只有「处理器没有在预算内返回」。
    /// 用本地 socket 起一个假接口，不依赖外网。
    #[test]
    fn async_http_bridge_delivers_both_styles() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for s in listener.incoming() {
                let mut s = match s {
                    Ok(s) => s,
                    Err(_) => break,
                };
                let mut buf = [0u8; 4096];
                let _ = s.read(&mut buf);
                let body = r#"{"ok":1}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes());
            }
        });

        let code = format!(
            r#"
              lx.on('request', async function (payload) {{
                if (payload.action !== 'musicUrl') return ''
                /* promise 风格 */
                const a = await lx.request('http://127.0.0.1:{port}/a', {{}})
                /* 回调风格 */
                const b = await new Promise(function (res) {{
                  lx.request('http://127.0.0.1:{port}/b', {{}}, function (e, r) {{ res(r) }})
                }})
                return a.body + '|' + b.body
              }})
              lx.send('inited', {{ sources: {{ tx: {{ qualitys: ['320k'] }} }} }})
            "#
        );
        let src = ChainSource { name: "本地口".into(), code };
        let host = ScriptHost::new();
        let out = host
            .resolve(&[src], "tx", "320k", &serde_json::json!({}), &HashMap::new(), 6_000)
            .unwrap();
        assert_eq!(out, r#"{"ok":1}|{"ok":1}"#);
    }

    /// 收件箱按脚本隔离：两个脚本并发取链，谁都不能把对方的响应收走。
    ///
    /// 收件箱是全进程共用的，`__lx_poll` 又是各线程各调各的。少了 owner
    /// 过滤时，A 的响应会被 B 取走丢掉，A 只能等到超时——而且发生时好时坏，
    /// 最难查。这里让两个脚本**同时**打同一个本地接口，两个都必须成功。
    #[test]
    fn http_box_isolated_per_script() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for s in listener.incoming() {
                let mut s = match s {
                    Ok(s) => s,
                    Err(_) => break,
                };
                let mut buf = [0u8; 4096];
                let _ = s.read(&mut buf);
                let body = r#"{"ok":1}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes());
            }
        });

        let mk = |name: &str, tag: &str| ChainSource {
            name: name.into(),
            code: format!(
                r#"
                  lx.on('request', async function () {{
                    const r = await lx.request('http://127.0.0.1:{port}/{tag}', {{}})
                    return r.body + '-{tag}'
                  }})
                  lx.send('inited', {{ sources: {{ tx: {{ qualitys: ['320k'] }} }} }})
                "#
            ),
        };
        let a = mk("甲", "a");
        let b = mk("乙", "b");
        let host = ScriptHost::new();
        let ha = host.clone();
        let hb = host.clone();
        let ta = std::thread::spawn(move || {
            ha.resolve(&[a], "tx", "320k", &serde_json::json!({}), &HashMap::new(), 6_000)
        });
        let tb = std::thread::spawn(move || {
            hb.resolve(&[b], "tx", "320k", &serde_json::json!({}), &HashMap::new(), 6_000)
        });
        assert_eq!(ta.join().unwrap().unwrap(), r#"{"ok":1}-a"#);
        assert_eq!(tb.join().unwrap().unwrap(), r#"{"ok":1}-b"#);
    }

    /// 并发之后**首选脚本仍然优先**：快的不能把用户配的顺序顶掉。
    ///
    /// 用户把某条脚本放第一位是有理由的（其它几条可能是聚合源、会返回试听）。
    /// 全并发最容易踩的坑是「谁先回用谁」，这里用一个「慢但优先」的首选
    /// 和一个「秒回」的第二条来钉住这个语义。
    #[test]
    fn preferred_script_wins_over_faster_backup() {
        let slow = r#"
          lx.on('request', async function () {
            await new Promise(function (r) { setTimeout(r, 900) })
            return 'https://example.com/preferred.mp3'
          })
          lx.send('inited', { sources: { tx: { qualitys: ['320k'] } } })
        "#;
        let fast = r#"
          lx.on('request', function () { return 'https://example.com/backup.mp3' })
          lx.send('inited', { sources: { tx: { qualitys: ['320k'] } } })
        "#;
        let host = ScriptHost::new();
        let scripts = vec![
            ChainSource { name: "首选".into(), code: slow.into() },
            ChainSource { name: "备选".into(), code: fast.into() },
        ];
        let url = host
            .resolve(&scripts, "tx", "320k", &serde_json::json!({}), &HashMap::new(), 8_000)
            .unwrap();
        assert_eq!(url, "https://example.com/preferred.mp3");
    }

    /// 压音质：只压高、不抬低。
    #[test]
    fn cap_quality_only_lowers() {
        assert_eq!(cap_quality("master", "320k"), "320k");
        assert_eq!(cap_quality("flac", "320k"), "320k");
        assert_eq!(cap_quality("320k", "320k"), "320k");
        /* 用户本来就设了 128k：不许偷偷往上要 */
        assert_eq!(cap_quality("128k", "320k"), "128k");
        /*
         * 现场取链的封顶是 `flac`（2026-12-10）：320k 会把「只有 flac 有货」
         * 的聚合源整首封死，日志里后台连败三首、前台同源 flac 秒出。
         */
        assert_eq!(cap_quality("master", "flac"), "flac");
        assert_eq!(cap_quality("flac", "flac"), "flac");
        assert_eq!(cap_quality("320k", "flac"), "320k");
    }

    /// 档位只留三档：请求档 → 320k → 128k（且只往下降，不往上要）。
    ///
    /// 2026-12-05 之前是全档位逐级降：master→atmos→hires→flac24bit→flac→320k→128k，
    /// 预算摊到每档只剩两秒多，前四个「几乎永远没货」的档位把时间吃光，
    /// 真正能出链的 320k 一次都轮不到。这条钉住档位形状。
    #[test]
    fn quality_ladder_caps_at_three() {
        let full = serde_json::json!({
            "sources": { "tx": { "qualitys": [
                "128k", "320k", "flac", "flac24bit", "hires", "atmos", "atmos_plus", "master"
            ] } }
        });
        assert_eq!(quality_ladder(&full, "tx", "master"), ["master", "320k", "128k"]);
        assert_eq!(quality_ladder(&full, "tx", "flac"), ["flac", "320k", "128k"]);
        assert_eq!(quality_ladder(&full, "tx", "320k"), ["320k", "128k"]);
        /* 只在 128k 时不该反手去要 320k */
        assert_eq!(quality_ladder(&full, "tx", "128k"), ["128k"]);
        /* 脚本只声明 128k：不许硬塞它没有的 320k */
        let only = serde_json::json!({ "sources": { "tx": { "qualitys": ["128k"] } } });
        assert_eq!(quality_ladder(&only, "tx", "master"), ["master", "128k"]);
    }

    /// 第一档卡死不返回时，后面的档位必须还能被轮到。
    ///
    /// 2026-12-05 的事故就是这个：锁屏切歌 52 次取链只有 4 次成功，失败全挂在
    /// 「音质 master 返回了空地址（已超时）」——一档把整轮预算吃光，降档形同
    /// 虚设，320k / 128k 一次都没试过。这条用例钉住「每档均分预算」。
    #[test]
    fn stuck_top_quality_falls_through_to_lower() {
        let code = r#"
          lx.on('request', async function (payload) {
            if (payload.info.type === 'master') {
              await new Promise(function () {})   /* 永不返回 */
              return ''
            }
            return 'https://example.com/320.mp3'
          })
          lx.send('inited', { sources: { tx: { qualitys: ['320k', 'master'] } } })
        "#;
        let host = ScriptHost::new();
        let scripts = vec![ChainSource { name: "卡死源".into(), code: code.into() }];
        let t = std::time::Instant::now();
        let url = host
            .resolve(&scripts, "tx", "master", &serde_json::json!({}), &HashMap::new(), 4_000)
            .expect("第一档卡住也要降档拿到 320k");
        assert_eq!(url, "https://example.com/320.mp3");
        assert!(
            t.elapsed().as_millis() < 4_500,
            "降档必须在整轮预算内完成，实际 {:?}",
            t.elapsed()
        );
    }

    /// 脚本加载时发出的请求（星海顶层令牌请求）不能被第一条取链任务清掉等待者。
    ///
    /// 2026-12-21 实锤：`__lx_start` 以前会 `waiters = {}`，把脚本启动时已经
    /// 发出的 `token.php` 回调抹掉，`tokenPromise` 永不落定；后台星海每一首
    /// 都卡满 12 秒报「取链超时」，日志里却一条 HTTP 失败都没有。
    #[test]
    fn pending_init_request_survives_first_call() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for s in listener.incoming() {
                let mut s = match s {
                    Ok(s) => s,
                    Err(_) => break,
                };
                let mut buf = [0u8; 4096];
                let _ = s.read(&mut buf);
                /* 故意慢一点：让令牌回调落在第一条任务开始之后 */
                std::thread::sleep(Duration::from_millis(150));
                let body = "tk123";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes());
            }
        });
        let code = format!(
            r#"
              let tokenPromise = new Promise(function (resolve) {{
                lx.request('http://127.0.0.1:{port}/token', {{}}, function (e, r) {{
                  resolve(r ? r.body : 'ERR')
                }})
              }})
              lx.on('request', async function () {{
                const tk = await tokenPromise
                return 'https://example.com/' + tk
              }})
              lx.send('inited', {{ sources: {{ tx: {{ qualitys: ['128k'] }} }} }})
            "#
        );
        let src = ChainSource { name: "慢令牌源".into(), code };
        let host = ScriptHost::new();
        let url = host
            .resolve(&[src], "tx", "128k", &serde_json::json!({}), &HashMap::new(), 2_500)
            .expect("顶层令牌请求的回调必须能落定");
        assert_eq!(url, "https://example.com/tk123");
    }

    /// 一档超时后重建 Runtime：下一首必须从干净状态开始，不能被上一首的
    /// 半截 Promise / 缓存状态继续连坐。
    #[test]
    fn timeout_rebuilds_runtime_for_next_call() {
        let code = r#"
          let poisoned = false;
          lx.on('request', async function (payload) {
            if (payload.info && payload.info.musicInfo && payload.info.musicInfo.hang) poisoned = true;
            if (poisoned) await new Promise(function () {});
            return 'https://example.com/ok';
          });
          lx.send('inited', { sources: { tx: { qualitys: ['128k'] } } });
        "#;
        let src = ChainSource { name: "超时源".into(), code: code.into() };
        let host = ScriptHost::new();
        let err = host
            .resolve(
                std::slice::from_ref(&src),
                "tx",
                "128k",
                &serde_json::json!({ "hang": true }),
                &HashMap::new(),
                1_500,
            )
            .unwrap_err();
        assert!(err.contains("取链超时"), "第一次该报超时：{err}");
        let url = host
            .resolve(&[src], "tx", "128k", &serde_json::json!({}), &HashMap::new(), 1_500)
            .expect("超时后下一轮要重建 Runtime 并成功");
        assert_eq!(url, "https://example.com/ok");
    }

    /// 空正文的音源不许静默跳过：必须报出「是哪个音源、空在哪」。
    ///
    /// 2026-11-24 那次事故里，前端把 `sources.json#名字` 当文件路径递过来，
    /// 原生读盘 ENOENT、整条链一个音源都没起来，日志只有一句笼统的
    /// 「读不到脚本」。这类失败必须能被一眼指认。
    #[test]
    fn empty_script_reports_which_source() {        let host = ScriptHost::new();
        let bad = ChainSource { name: "坏源".into(), code: "  ".into() };
        let err = host
            .resolve(&[bad], "tx", "320k", &serde_json::json!({}), &HashMap::new(), 2_000)
            .unwrap_err();
        assert!(err.contains("坏源"), "错误里要带音源名：{err}");
        assert!(err.contains("空"), "错误里要说清是正文空：{err}");
    }

    #[test]
    fn cookie_merge_keeps_caller_first() {
        assert_eq!(merge_cookie("a=1; b=2", "b=9; c=3"), "a=1; b=2; c=3");
    }

    /// 本机探针：确认脚本宿主的 http 桥到底能不能出网、要多久。
    ///
    /// 2026-12-04 那轮里，iOS 上 5 条脚本每条都「取链超时」，而同一时刻前端
    /// WebView 1~2 秒就取到了。两个通道的差别只可能在 HTTP 层，所以要能把
    /// 「桥本身通不通」和「脚本逻辑对不对」分开来看。默认 ignore，联网手动跑：
    ///   cargo test --manifest-path src-tauri/Cargo.toml probe_http_bridge -- --ignored --nocapture
    #[test]
    #[ignore]
    fn probe_http_bridge() {
        let jar = HashMap::new();
        for url in ["https://www.baidu.com/", "https://music.163.com/api/search/get?s=test&type=1&limit=1"] {
            let t0 = std::time::Instant::now();
            let lg: LogFn = std::sync::Arc::new(|l: &str| println!("{l}"));
            let out = http_bridge(&serde_json::json!({ "url": url }).to_string(), &jar, &lg);
            let ms = t0.elapsed().as_millis();
            let brief: String = out.chars().take(180).collect();
            println!("[bridge] {url} -> {ms}ms {brief}");
        }
        for url in ["https://www.baidu.com/"] {
            let t0 = std::time::Instant::now();
            let r = crate::net::request("GET", url, &HashMap::new(), None, None, false, 12_000);
            let ms = t0.elapsed().as_millis();
            println!("[net   ] {url} -> {ms}ms {:?}", r.map(|v| v.status));
        }
    }

    /// 前端 `native_chain` 的 payload 契约（字段名 / 默认值 / 原始对象原样保留）。
    ///
    /// 这条测试盯的是「前后端对不上」这一类事故：改名字、改大小写、忘记默认值，
    /// 在 iOS 上表现为「后台接歌偶尔能接、偶尔不能」，日志里什么都看不出来。
    #[test]
    fn chain_payload_contract() {
        let json = serde_json::json!({
            "scripts": [{ "name": "洛雪音源1", "code": "lx.on('request', () => '')" }],
            "cookies": { "tx": "a=1" },
            "items": [{
                "index": 7,
                "id": "tx_m1",
                "platform": "tx",
                "quality": "320k",
                "raw": "{\"songmid\":\"m1\",\"nested\":{\"k\":[1,2,3]}}",
                "duration": 201.5,
                "title": "歌名",
                "artist": "歌手",
                "album": "专辑",
                "cover": "https://x/y.jpg"
            }],
            "loop": true
        });
        let p: ChainPayload = serde_json::from_value(json).unwrap();
        assert!(p.looping, "loop 必须映射到 looping");
        assert_eq!(p.scripts.len(), 1);
        assert_eq!(p.scripts[0].name, "洛雪音源1");
        assert!(p.scripts[0].code.contains("lx.on"), "脚本体必须原样收到");
        assert_eq!(p.cookies.get("tx").map(String::as_str), Some("a=1"));
        let it = &p.items[0];
        assert_eq!(it.index, 7);
        assert_eq!(it.id, "tx_m1");
        assert_eq!(it.quality, "320k");
        assert_eq!(it.duration, 201.5);
        /* 原始对象必须能原样还给脚本（含嵌套数组），不能被吃掉字段 */
        let back: serde_json::Value =
            serde_json::from_str(it.raw.as_ref().expect("raw 必须保留")).unwrap();
        assert_eq!(back["songmid"], "m1");
        assert_eq!(back["nested"]["k"][2], 3);

        // 老 payload（没有 loop / id / path / scripts）照样能读：默认值兜住
        let old: ChainPayload = serde_json::from_str(
            r#"{"cookies":{},"items":[{"index":0,"platform":"wy","title":"x"}]}"#,
        )
        .unwrap();
        assert!(!old.looping);
        assert!(old.scripts.is_empty());
        assert_eq!(old.items[0].id, "");
        assert!(old.items[0].path.is_none());
        assert!(old.items[0].raw.is_none());
    }

    /// 熔断：连续三次网络失败进冷却，成功一次就复活。
    /// 全冷却兜底放行必须受节流：短时间窗内反复调用不能再把死源全放出来。
    #[test]
    fn health_reset_all_is_throttled() {
        let k = "测试源#resetthrottle";
        let t = 50_000_000u64;
        assert_eq!(health::note_net_fail(k, t), None);
        assert_eq!(health::note_net_fail(k, t), None);
        assert!(health::note_net_fail(k, t).is_some());
        assert!(health::cooling(k, t));
        health::mark_reset(t);
        assert!(
            !health::try_reset_all(t + 10_000, COLD_RESET_GAP_MS),
            "节流窗内不许放行"
        );
        assert!(health::cooling(k, t + 10_000), "拒绝放行时冷却必须保留");
        assert!(
            health::try_reset_all(t + COLD_RESET_GAP_MS, COLD_RESET_GAP_MS),
            "过了节流窗才放行"
        );
        assert!(!health::cooling(k, t + COLD_RESET_GAP_MS));
    }

    /// 同一脚本槽位上的新任务必须抢占卡住的旧任务，不能排队等旧任务超时。
    #[test]
    fn new_resolve_preempts_stuck_job_on_same_slot() {
        let code = r#"
          lx.on('request', function (payload) {
            if (payload.info && payload.info.musicInfo && payload.info.musicInfo.hang) {
              return new Promise(function () {});
            }
            return 'https://example.com/fast';
          });
          lx.send('inited', { sources: { tx: { qualitys: ['128k'] } } });
        "#;
        let src = ChainSource {
            name: "可抢占源".into(),
            code: code.into(),
        };
        let host = ScriptHost::new();
        let host1 = host.clone();
        let src1 = src.clone();
        let old = std::thread::spawn(move || {
            host1.resolve(
                &[src1],
                "tx",
                "128k",
                &serde_json::json!({ "hang": true }),
                &HashMap::new(),
                10_000,
            )
        });
        std::thread::sleep(Duration::from_millis(150));
        let t0 = Instant::now();
        let url = host
            .resolve(
                &[src],
                "tx",
                "128k",
                &serde_json::json!({}),
                &HashMap::new(),
                10_000,
            )
            .expect("新任务必须抢占成功");
        assert_eq!(url, "https://example.com/fast");
        assert!(
            t0.elapsed().as_millis() < 2_500,
            "被抢占的旧任务不能堵住新任务：{:?}",
            t0.elapsed()
        );
        let r = old.join().unwrap();
        let e = r.expect_err("旧任务应被取消");
        assert!(e.contains("取链已取消"), "旧任务应报取链已取消：{e}");
    }

    #[test]
    fn health_opens_after_three_net_fails() {
        /* key 带后缀，避开并行跑的其他用例（表是进程级静态） */
        let k = "测试源#trip1";
        assert_eq!(health::note_net_fail(k, 1_000), None, "第一次只记账");
        assert_eq!(health::note_net_fail(k, 1_000), None, "第二次只记账");
        assert!(!health::cooling(k, 1_000), "两次还不该熔断");
        let cool = health::note_net_fail(k, 1_000).expect("第三次该熔断");
        assert_eq!(cool, 5 * 60_000, "第一次冷静 5 分钟");
        assert!(health::cooling(k, 1_000));
        assert!(health::cooling(k, 1_000 + 4 * 60_000), "冷却期内一直在冷却");
        assert!(!health::cooling(k, 1_000 + 5 * 60_000), "到点自己放出来");
        /* 成功一次：连败和冷却一起清 */
        health::note_ok(k);
        assert!(!health::cooling(k, 1_000));
    }

    /// 熔断的额外判据只该多认「无效URL」，别把别的错误也拉进来。
    ///
    /// 2026-12-09 的日志：FFAPI 稳定回 `返回无效URL`，一轮轮打满 25 次也
    /// 没被冷落过；而「返回了空地址」在**秒回**时是真没货（冷门歌换一首
    /// 就有了），拿它熔断会误伤。两者必须分开。
    #[test]
    fn dead_like_only_adds_invalid_url() {
        assert!(dead_like("FFAPI: 返回无效URL"));
        assert!(dead_like("FFAPI: 返回无效 URL"));
        /* 网络类照旧算 */
        assert!(dead_like("取链超时"));
        assert!(dead_like("yy.zddyr.top DNS 解析失败"));
        /* 明确「没货」但没耗预算：不算 */
        assert!(!dead_like("音质 320k 返回了空地址"));
        /* 脚本压根不支持这个平台：也不算（换个平台就有） */
        assert!(!dead_like("音源未声明支持 wy"));
    }

    /// 反复熔断要越冷越久（老挂的源别每 5 分钟就来试一次），封顶半小时。
    #[test]
    fn health_backoff_grows_and_caps() {
        let k = "测试源#trip2";
        let mut t = 10_000_000u64;
        let mut cools = Vec::new();
        for _ in 0..5 {
            let mut got = None;
            for _ in 0..3 {
                got = health::note_net_fail(k, t);
            }
            let c = got.expect("每轮三次失败都该熔断");
            cools.push(c);
            /* 跳过冷却期：模拟「放出来又挂了」 */
            t += c + 1;
        }
        assert_eq!(cools[0], 5 * 60_000);
        assert_eq!(cools[1], 10 * 60_000);
        assert_eq!(cools[2], 10 * 60_000, "到顶就是 10 分钟，不再往上翻");
        assert_eq!(cools[3], 10 * 60_000, "封顶 10 分钟");
        assert_eq!(cools[4], 10 * 60_000);
    }

    /// 只有网络层错误算失败：空地址 / 不支持平台不该把源熔断。
    #[test]
    fn net_like_only_counts_network() {
        assert!(net_like("音质 master 返回了空地址（已超时）"));
        assert!(net_like("yy.zddyr.top DNS 解析失败"));
        assert!(net_like("Connection refused"));
        assert!(!net_like("音质 320k 返回了空地址"));
        assert!(!net_like("音源未声明支持 wy"));
        assert!(!net_like("脚本正文是空的"));
    }

    /// 预算到点必须报「取链超时」，不能把空 value 伪装成「音质 X 返回了空地址」。
    ///
    /// 2026-12-16 13:18 实锤：三个聚合源每次都在 9s（分三档各 3s）被 pump 强收，
    /// 却全报「空地址」→ relay 判成「歌没有」连跳四首。这里钉死：超时 = Err(取链超时)，
    /// 只有脚本真的 resolve 了空串才算「空地址」。
    #[test]
    fn handler_timeout_is_not_empty_answer() {
        let rt = Runtime::new().unwrap();
        let ctx = Context::full(&rt).unwrap();
        ctx.with(|ctx| {
            ctx.eval::<(), _>(HOST_SHIM.as_bytes()).unwrap();
            ctx.eval::<(), _>(
                "globalThis.__lx_handlers.push(function(){ return new Promise(function(){}); })",
            )
            .unwrap();
            let r = call_handler(&ctx, &serde_json::json!({}), wall_ms() + 120, None);
            let e = r.unwrap_err();
            assert_eq!(e.msg, "取链超时");
            assert!(e.timed_out, "超时要标出来，好让宿主重建 Runtime");
            ctx.eval::<(), _>(
                "globalThis.__lx_handlers[0] = function(){ return Promise.resolve(''); }",
            )
            .unwrap();
            let ok = call_handler(&ctx, &serde_json::json!({}), wall_ms() + 500, None);
            assert_eq!(ok.unwrap(), "");
        });
    }

    /// 设备级网络故障指纹：只认 DNS / TCP 连接层。
    /// 样例取自 2026-12-14 真机断网日志；读超时（服务器活着但慢）不收。
    #[test]
    fn device_net_dead_fingerprints() {
        assert!(device_net_dead(
            "https://yy.zddyr.top/lx/api/?source=kg: Dns Failed: resolve dns name 'yy.zddyr.top:443': failed to lookup address information: nodename nor servname provided, or not known"
        ));
        assert!(device_net_dead(
            "https://api.xinghai.com/lx/api/?source=kg: Connection Failed: Connect error: connection timed out"
        ));
        assert!(device_net_dead("Network Error: network unreachable"));
        assert!(device_net_dead(
            "https://songsearch.kugou.com/song_search_v2: Connection Failed: Connect error: Network is unreachable (os error 51)"
        ));
        assert!(device_net_dead(
            "https://m.kugou.com/app/i/getSongInfo.php: Network Error: native_tls handshake timed out: native_tls handshake timed out"
        ));
        /* 服务器活着但读响应慢：不算设备级故障 */
        assert!(!device_net_dead(
            "Network Error: Error encountered in the status line: timed out reading response"
        ));
        /* 源正常应答的业务错误：不算 */
        assert!(!device_net_dead("HTTP 410"));
        assert!(!device_net_dead("音质 128k 返回了空地址"));
    }
}
