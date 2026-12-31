//! 原生播放引擎：rodio（内部 symphonia）解码输出。
//!
//! 设计要点：`rodio::OutputStream` 不是 Send，不能直接放进 Tauri 的 State。
//! 因此音频对象（OutputStream / Sink）活在一个专用线程里，外部只持有
//! `Player` 句柄（Send + Sync），通过 mpsc 发命令、通过共享原子量读状态。

mod progress;
mod relay_recovery;
use progress::{MediaClock, OutputWatch};
use relay_recovery::relay_retry_later;
use rodio::mixer::Mixer;
use rodio::{Decoder, OutputStreamBuilder, Sink, Source};
use rustfft::num_complex::Complex;
use rustfft::{Fft, FftPlanner};
use std::collections::VecDeque;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/* ------------------------------------------------------------------ */
/* 诊断日志                                                            */
/* ------------------------------------------------------------------ */

/// app 日志目录，由 lib.rs 启动时注入。
///
/// 打包版是 `windows_subsystem = "windows"`，没有控制台，`eprintln!` 写进虚空；
/// 而 seek 耗时、重拉流这类问题只能靠事后取证，所以这里统一落到同一个日志文件
/// （按天分文件、留 3 天，见 `crate::write_log_at`）。
static LOG_DIR: OnceLock<std::path::PathBuf> = OnceLock::new();

pub fn set_log_dir(p: std::path::PathBuf) {
    let _ = LOG_DIR.set(p);
}

/// 启动时注入的 AppHandle：原生自动接下一首时要顺手更新系统媒体卡片。
static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

pub fn attach_app(app: tauri::AppHandle) {
    let _ = APP.set(app);
}

/// 这条音频是不是「只有试听的片段」。
///
/// 酷我（及其它平台）对会员 / 无版权曲目不报错，而是回一段几十秒的音频，
/// 里面叠一句「当前音乐仅在 XX 客户端播放」的语音——用户 2026-11-26 报的
/// 后台语音提示就是它。文件头读出的真实时长是硬证据：比队列声明的整首短
/// 一大截（< 60% 且至少短 30 秒），就是片段，不能喂给播放器。
///
/// 判据和前端 `PlayerProvider.tsx` 的试听识别（约 1336 行）保持同一套：
/// `expect >= 90 && real < expect * 0.6 && expect - real >= 30`。
/// 前端那道只在点播那条路、且要等出声后才生效；后台 relay / 预取走的是
/// 原生这条路，JS 在息屏时被冻结，必须在这里自己挡住。
///
/// `real <= 0` 表示这个封装读不出时长（m4a 的 moov 在尾部、流媒体无 Xing），
/// 这时**不判**——宁可放过一段正常歌，也不能把读不出时长的都当片段丢掉。
fn is_trial_clip(real: f64, expect: f64) -> bool {
    expect >= 90.0 && real > 0.0 && real < expect * 0.6 && expect - real >= 30.0
}

/// 探活结果像不像试听片段 / 平台提示音。
///
/// 比 `is_trial_clip` 多一条**体积兜底**：时长读不出来时（m4a 的 moov 在尾部、
/// 服务端不回 content-length），一个「声称两分钟以上、实际不到 1.5MB」的文件
/// 基本只可能是试听或提示音——整曲 4 分钟至少 3MB。
/// 2026-12-03「关不上的窗」就是时长读不出被放进了预告表，曲终接上才听见
/// 12.7 秒的酷我提示音。
fn looks_like_trial(p: &crate::net::ProbeAudio, expect: f64) -> bool {
    is_trial_clip(p.duration, expect)
        || (p.duration <= 0.0 && p.total > 0 && p.total < 1_500_000 && expect >= 120.0)
}

pub(crate) fn log_line(line: &str) {
    let Some(dir) = LOG_DIR.get() else {
        eprintln!("{line}");
        return;
    };
    crate::write_log_at(dir, line);
}

/* ------------------------------------------------------------------ */
/* 音效：三段 EQ（低架 / 峰值 / 高架）+ 前置增益 + 软限幅               */
/* ------------------------------------------------------------------ */

use std::sync::atomic::AtomicU32;

/// f32 ↔ 原子量：参数要在音频线程（每个采样都在跑）和 UI 命令之间共享，
/// 用 Mutex 会在每个采样点锁一次，直接存 bit 模式完事。
fn f32_of(bits: u32) -> f32 {
    f32::from_bits(bits)
}
fn bits_of(v: f32) -> u32 {
    v.to_bits()
}

/// 音效参数。
/// 五段增益（dB）+ 前置增益 + 声道平衡 + 空间音效，和前端 `FX_BANDS_HZ` 一一对应。
/// 预设就是这几组数字，用户拖推子改的也是这些——自定义与预设天然是同一种东西。
pub struct FxParams {
    /// 五段增益（dB），频点见 `FX_BANDS_HZ`
    pub bands: [AtomicU32; 5],
    /// 前置增益（dB）：抬整体音量，配合软限幅用来「显得更响」
    pub pre: AtomicU32,
    /// 声道平衡：-1 全左 · 0 居中 · +1 全右
    pub balance: AtomicU32,
    /// 空间音效：0 关 · 1 3D 旋转 · 2 宽广 · 3 耳机增强 · 4 现场（与安卓一致）
    pub space: AtomicU32,
}

impl Default for FxParams {
    fn default() -> Self {
        Self {
            bands: std::array::from_fn(|_| AtomicU32::new(bits_of(0.0))),
            pre: AtomicU32::new(bits_of(0.0)),
            balance: AtomicU32::new(bits_of(0.0)),
            space: AtomicU32::new(0),
        }
    }
}

/// 五段的中心频率（Hz）。**必须与前端 `FX_BANDS_HZ` 一致**，否则同样的预设两端形状不同。
pub const FX_BANDS_HZ: [f32; 5] = [60.0, 230.0, 910.0, 3600.0, 14000.0];
/// 中间三段的 Q（首尾是架式滤波器，不用 Q）
const FX_MID_Q: f32 = 1.0;

/// 一个双二阶（Transposed Direct Form II）的单声道状态
#[derive(Clone, Copy, Default)]
struct BiquadState {
    z1: f32,
    z2: f32,
}

#[derive(Clone, Copy)]
struct Biquad {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
}

impl Default for Biquad {
    fn default() -> Self {
        // 直通
        Self { b0: 1.0, b1: 0.0, b2: 0.0, a1: 0.0, a2: 0.0 }
    }
}

impl Biquad {
    /// RBJ cookbook 低架滤波器
    fn low_shelf(f0: f32, gain_db: f32, fs: f32) -> Self {
        if gain_db.abs() < 0.01 {
            return Self::default();
        }
        let a = 10f32.powf(gain_db / 40.0);
        let w0 = 2.0 * std::f32::consts::PI * (f0 / fs).clamp(1.0e-4, 0.49);
        let cw = w0.cos();
        let sw = w0.sin();
        let alpha = sw / 2.0 * (2.0_f32).sqrt(); // S = 1
        let sa = a.sqrt();
        let b0 = a * ((a + 1.0) - (a - 1.0) * cw + 2.0 * sa * alpha);
        let b1 = 2.0 * a * ((a - 1.0) - (a + 1.0) * cw);
        let b2 = a * ((a + 1.0) - (a - 1.0) * cw - 2.0 * sa * alpha);
        let a0 = (a + 1.0) + (a - 1.0) * cw + 2.0 * sa * alpha;
        let a1 = -2.0 * ((a - 1.0) + (a + 1.0) * cw);
        let a2 = (a + 1.0) + (a - 1.0) * cw - 2.0 * sa * alpha;
        Self { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 }
    }

    /// RBJ cookbook 高架滤波器
    fn high_shelf(f0: f32, gain_db: f32, fs: f32) -> Self {
        if gain_db.abs() < 0.01 {
            return Self::default();
        }
        let a = 10f32.powf(gain_db / 40.0);
        let w0 = 2.0 * std::f32::consts::PI * (f0 / fs).clamp(1.0e-4, 0.49);
        let cw = w0.cos();
        let sw = w0.sin();
        let alpha = sw / 2.0 * (2.0_f32).sqrt();
        let sa = a.sqrt();
        let b0 = a * ((a + 1.0) + (a - 1.0) * cw + 2.0 * sa * alpha);
        let b1 = -2.0 * a * ((a - 1.0) + (a + 1.0) * cw);
        let b2 = a * ((a + 1.0) + (a - 1.0) * cw - 2.0 * sa * alpha);
        let a0 = (a + 1.0) - (a - 1.0) * cw + 2.0 * sa * alpha;
        let a1 = 2.0 * ((a - 1.0) - (a + 1.0) * cw);
        let a2 = (a + 1.0) - (a - 1.0) * cw - 2.0 * sa * alpha;
        Self { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 }
    }

    /// RBJ cookbook 峰值滤波器
    fn peaking(f0: f32, gain_db: f32, q: f32, fs: f32) -> Self {
        if gain_db.abs() < 0.01 {
            return Self::default();
        }
        let a = 10f32.powf(gain_db / 40.0);
        let w0 = 2.0 * std::f32::consts::PI * (f0 / fs).clamp(1.0e-4, 0.49);
        let cw = w0.cos();
        let sw = w0.sin();
        let alpha = sw / (2.0 * q.max(0.1));
        let b0 = 1.0 + alpha * a;
        let b1 = -2.0 * cw;
        let b2 = 1.0 - alpha * a;
        let a0 = 1.0 + alpha / a;
        let a1 = -2.0 * cw;
        let a2 = 1.0 - alpha / a;
        Self { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 }
    }

    #[inline]
    fn tick(&self, x: f32, st: &mut BiquadState) -> f32 {
        let y = self.b0 * x + st.z1;
        st.z1 = self.b1 * x - self.a1 * y + st.z2;
        st.z2 = self.b2 * x - self.a2 * y;
        y
    }
}

/// 音效处理源：解码 → EQ → 空间音效 → 频谱取样 → 声卡。
/// 系数每 512 个采样刷一次（参数是原子的，不能每个采样都读）。
struct FxSource<S> {
    inner: S,
    params: Arc<FxParams>,
    sample_rate: u32,
    channels: u16,
    /// 每声道的五段滤波状态
    st: Vec<[BiquadState; 5]>,
    filters: [Biquad; 5],
    pre_gain: f32,
    /// 声道平衡：左右各一个增益（往哪边偏就把另一侧压下去）
    gain_l: f32,
    gain_r: f32,
    /// 增益平滑后的当前值（逐采样逼近目标，避免拖推子时的台阶声）
    pre_cur: f32,
    gl_cur: f32,
    gr_cur: f32,
    ramp_k: f32,
    /// 还没刷新系数的采样数
    countdown: u32,
    ch_idx: usize,
    flat: bool,
    /// 空间音效（0..4），以及它要用到的状态
    space: u8,
    prev_l: f32,
    prev_r: f32,
    ring_l: [f32; 192],
    ring_r: [f32; 192],
    ri: usize,
    lfo: f32,
    w_rot: f32,
    itd_max: i32,
    ear_d: i32,
    lp_l: f32,
    lp_r: f32,
    lp_a: f32,
    c_l: Vec<f32>,
    c_r: Vec<f32>,
    ci_l: usize,
    ci_r: usize,
    damp_l: f32,
    damp_r: f32,
    /// 每帧算一次的摆位（左右增益 + 双耳时差采样数）
    pan_gl: f32,
    pan_gr: f32,
    pan_d: i32,
}

impl<S: Source> FxSource<S> {
    fn new(inner: S, params: Arc<FxParams>) -> Self {
        let sample_rate = inner.sample_rate().max(8000);
        let channels = inner.channels().max(1);
        let fs = sample_rate as f32;
        Self {
            inner,
            params,
            sample_rate,
            channels,
            st: vec![[BiquadState::default(); 5]; channels as usize],
            filters: [Biquad::default(); 5],
            pre_gain: 1.0,
            gain_l: 1.0,
            gain_r: 1.0,
            pre_cur: 1.0,
            gl_cur: 1.0,
            gr_cur: 1.0,
            /* 12ms 到位：再快听得见「啪」，再慢推子拖尾 */
            ramp_k: 1.0 - (-1.0 / (0.012 * fs)).exp(),
            countdown: 0,
            ch_idx: 0,
            flat: true,
            space: 0,
            prev_l: 0.0,
            prev_r: 0.0,
            ring_l: [0.0; 192],
            ring_r: [0.0; 192],
            ri: 0,
            lfo: 0.0,
            /* 一圈约 12 秒，和安卓 `FxAudioProcessor` 同一个节奏 */
            w_rot: (std::f64::consts::PI * 2.0 * 0.085 / sample_rate as f64) as f32,
            itd_max: (fs * 0.0005).max(1.0) as i32,
            ear_d: (fs * 0.00032).max(1.0) as i32,
            lp_a: (1.0 - (-2.0 * std::f64::consts::PI * 700.0 / sample_rate as f64).exp()) as f32,
            lp_l: 0.0,
            lp_r: 0.0,
            c_l: vec![0.0; (fs * 0.023) as usize + 8],
            c_r: vec![0.0; (fs * 0.029) as usize + 8],
            ci_l: 0,
            ci_r: 0,
            damp_l: 0.0,
            damp_r: 0.0,
            pan_gl: 1.0,
            pan_gr: 1.0,
            pan_d: 0,
        }
    }

    fn refresh(&mut self) {
        let p = &self.params;
        let bands: [f32; 5] = std::array::from_fn(|i| f32_of(p.bands[i].load(Ordering::Relaxed)));
        let pre_db = f32_of(p.pre.load(Ordering::Relaxed));
        let bal = f32_of(p.balance.load(Ordering::Relaxed)).clamp(-1.0, 1.0);
        let sp = p.space.load(Ordering::Relaxed).min(4) as u8;

        self.flat = bands.iter().all(|b| b.abs() < 0.01)
            && pre_db.abs() < 0.01
            && bal.abs() < 0.001
            && sp == 0;

        let fs = self.sample_rate as f32;
        for i in 0..5 {
            self.filters[i] = match i {
                0 => Biquad::low_shelf(FX_BANDS_HZ[0], bands[i], fs),
                4 => Biquad::high_shelf(FX_BANDS_HZ[4], bands[i], fs),
                _ => Biquad::peaking(FX_BANDS_HZ[i], bands[i], FX_MID_Q, fs),
            };
        }
        self.pre_gain = 10f32.powf(pre_db / 20.0);
        /* 平衡：-1 全左（右声道归零）… +1 全右，居中时两侧都是 1 */
        self.gain_l = if bal <= 0.0 { 1.0 } else { 1.0 - bal };
        self.gain_r = if bal >= 0.0 { 1.0 } else { 1.0 + bal };

        /* 切换空间音效时清一次状态：不切的话每个 512 采样都清等于把滤波器
         * 瞬态重来一遍（每秒 86 次的「滋滋」声，老版本就踩过这个坑）。 */
        if sp != self.space {
            self.space = sp;
            self.ring_l.fill(0.0);
            self.ring_r.fill(0.0);
            self.c_l.fill(0.0);
            self.c_r.fill(0.0);
            self.ri = 0;
            self.ci_l = 0;
            self.ci_r = 0;
            self.damp_l = 0.0;
            self.damp_r = 0.0;
            self.lp_l = 0.0;
            self.lp_r = 0.0;
            self.lfo = 0.0;
        }
        self.countdown = 512;
    }

    /// 连续软限幅。
    ///
    /// 老版本写的是 `if x.abs() > 0.98 { x.tanh() }` —— tanh(0.98)≈0.753，
    /// 于是刚过 0.98 的采样会直接掉到 0.75，波形上是一道垂直台阶，
    /// 每次越过都多一批谐波，听感就是持续的「滋滋」电流声。
    /// 现在拐点 0.85，且值与一阶导都连续。
    #[inline]
    fn soft_clip(x: f32) -> f32 {
        const KNEE: f32 = 0.85;
        let a = x.abs();
        if a <= KNEE {
            return x;
        }
        let head = 1.0 - KNEE;
        let y = KNEE + head * ((a - KNEE) / head).tanh();
        if x < 0.0 {
            -y
        } else {
            y
        }
    }
}

impl<S: Source> Iterator for FxSource<S> {
    type Item = f32;
    fn next(&mut self) -> Option<f32> {
        let s = self.inner.next()?;
        if self.countdown == 0 {
            self.refresh();
        }
        self.countdown = self.countdown.saturating_sub(1);

        // rodio 0.21 起解码器输出就是 f32（-1..1），EQ 直通处理，不用再过 i16 量化
        // 声道指针必须无条件推进：放在 flat 提前返回之后，从「原声」切到某个预设的
        // 那个采样上左右声道会错位一格（听不出来，但没必要留着）
        let ch = self.ch_idx.min(self.st.len().saturating_sub(1));
        let last_ch = self.ch_idx + 1 >= self.channels.max(1) as usize;
        self.ch_idx = (self.ch_idx + 1) % self.channels.max(1) as usize;
        if self.flat {
            return Some(s);
        }

        /* 增益逐采样平滑：参数是每 512 采样刷一次的，直接乘上去就是一级一级的台阶，
         * 拖推子时是「咔哒」声。12ms 逼近目标，听不出延迟也听不出台阶。 */
        self.pre_cur += (self.pre_gain - self.pre_cur) * self.ramp_k;
        self.gl_cur += (self.gain_l - self.gl_cur) * self.ramp_k;
        self.gr_cur += (self.gain_r - self.gr_cur) * self.ramp_k;

        let mut x = s * self.pre_cur;
        /* 先拷出来：下面要可变借 self.st，同一轮里再去读 self.filters 会撞借用检查 */
        let filters = self.filters;
        let st = &mut self.st[ch];
        for i in 0..5 {
            x = filters[i].tick(x, &mut st[i]);
        }

        if self.space != 0 {
            x = self.space_sample(x, ch, last_ch);
        }

        x *= if ch % 2 == 0 { self.gl_cur } else { self.gr_cur };
        Some(Self::soft_clip(x))
    }
}

impl<S: Source> FxSource<S> {
    /// 空间音效：逐声道处理，但靠环缓冲拿到另一声道的历史。
    ///
    /// 迭代器一次只能交出一个采样（左、右、左、右…），拿不到「同一帧的两只耳朵」，
    /// 所以真正的双耳处理只能靠环缓冲：左声道写进去、右声道读它 1 个采样前的值。
    /// 22µs 的偏差在任何空间效果里都听不出来，换来的是不必把整条链路改成成帧处理。
    fn space_sample(&mut self, x: f32, ch: usize, last_ch: bool) -> f32 {
        let n = self.ring_l.len();
        let right = ch % 2 == 1;
        if right {
            self.ring_r[self.ri] = x;
        } else {
            self.ring_l[self.ri] = x;
        }

        let out = match self.space {
            /* 3D 旋转：等功率左右摆动 + 双耳时差 */
            1 => {
                if !right {
                    self.lfo += self.w_rot;
                    if self.lfo > std::f32::consts::TAU {
                        self.lfo -= std::f32::consts::TAU;
                    }
                    let s = self.lfo.sin();
                    let pan = 0.5 + 0.5 * s;
                    self.pan_gl = (pan * std::f32::consts::FRAC_PI_2).cos();
                    self.pan_gr = (pan * std::f32::consts::FRAC_PI_2).sin();
                    self.pan_d = ((0.5 - 0.5 * s) * self.itd_max as f32) as i32;
                    (0.45 + 0.55 * self.pan_gl) * x
                } else {
                    let d = (self.pan_d.max(1) as usize) % n;
                    let rd = self.ring_r[(self.ri + n - d) % n];
                    (0.45 + 0.55 * self.pan_gr) * rd
                }
            }
            /* 宽广环绕：Mid/Side 把侧信号拉大 */
            2 => {
                let other = if right { self.prev_l } else { self.prev_r };
                let m = (x + other) * 0.5;
                let sd = (x - other) * 0.5 * 1.75;
                if right {
                    m - sd
                } else {
                    m + sd
                }
            }
            /* 耳机增强：对侧串音 + 700Hz 低通 */
            3 => {
                let d = (self.ear_d.max(1) as usize) % n;
                if right {
                    let ld = self.ring_l[(self.ri + n - d) % n];
                    self.lp_r += (ld - self.lp_r) * self.lp_a;
                    0.92 * x + 0.30 * self.lp_r
                } else {
                    let rd = self.ring_r[(self.ri + n - d) % n];
                    self.lp_l += (rd - self.lp_l) * self.lp_a;
                    0.92 * x + 0.30 * self.lp_l
                }
            }
            /* 现场：左右两条不同长度的短梳状，做早期反射 */
            4 => {
                if right {
                    let y = self.c_r[self.ci_r];
                    self.damp_r = y * 0.55 + self.damp_r * 0.45;
                    self.c_r[self.ci_r] = x + self.damp_r * 0.52;
                    self.ci_r = (self.ci_r + 1) % self.c_r.len();
                    x + y * 0.32
                } else {
                    let y = self.c_l[self.ci_l];
                    self.damp_l = y * 0.55 + self.damp_l * 0.45;
                    self.c_l[self.ci_l] = x + self.damp_l * 0.52;
                    self.ci_l = (self.ci_l + 1) % self.c_l.len();
                    x + y * 0.32
                }
            }
            _ => x,
        };

        if right {
            self.prev_r = x;
        } else {
            self.prev_l = x;
        }
        if last_ch {
            self.ri = (self.ri + 1) % n;
        }
        out
    }
}

impl<S: Source> Source for FxSource<S> {
    fn current_span_len(&self) -> Option<usize> {
        self.inner.current_span_len()
    }
    fn channels(&self) -> u16 {
        self.inner.channels()
    }
    fn sample_rate(&self) -> u32 {
        self.inner.sample_rate()
    }
    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }
    fn try_seek(&mut self, pos: Duration) -> Result<(), rodio::source::SeekError> {
        for s in self.st.iter_mut() {
            *s = [BiquadState::default(); 5];
        }
        self.ring_l.fill(0.0);
        self.ring_r.fill(0.0);
        self.c_l.fill(0.0);
        self.c_r.fill(0.0);
        self.ri = 0;
        self.ci_l = 0;
        self.ci_r = 0;
        self.damp_l = 0.0;
        self.damp_r = 0.0;
        self.lp_l = 0.0;
        self.lp_r = 0.0;
        self.prev_l = 0.0;
        self.prev_r = 0.0;
        self.ch_idx = 0;
        self.inner.try_seek(pos)
    }
}

/* ------------------------------------------------------------------ */
/* 频谱：在解码源上取样做 FFT                                          */
/* ------------------------------------------------------------------ */

/// 输出给前端的频段数量（对数分布，低频多、高频少，观感更接近常见播放器）
pub const SPECTRUM_BANDS: usize = 40;
const FFT_SIZE: usize = 2048;
const F_LO: f32 = 45.0;
const F_HI: f32 = 16000.0;

/// 频谱数据。
///
/// **不能用 Mutex**：写入方是 cpal 的实时音频回调，读取方是每帧都在跑的前端 IPC。
/// 一旦 UI 线程持锁时被调度出去（本机 `gpu-off=1` 走 WARP 软渲染，这种情况很频繁），
/// 音频回调就得在原地等锁——表现出来就是「放歌一顿一顿」。
/// 这里改成 40 个原子量：写和读都不阻塞对方，代价只是一次 Acquire/Release 都没有（Relaxed 足够，
/// 频谱本来就是「最近一次快照」，晚一帧无所谓）。
pub struct Spectrum {
    bands: [AtomicU32; SPECTRUM_BANDS],
}

impl Default for Spectrum {
    fn default() -> Self {
        Self { bands: std::array::from_fn(|_| AtomicU32::new(0)) }
    }
}

impl Spectrum {
    pub fn snapshot(&self) -> Vec<f32> {
        self.bands.iter().map(|b| f32::from_bits(b.load(Ordering::Relaxed))).collect()
    }
    fn store(&self, vals: &[f32]) {
        for (b, v) in self.bands.iter().zip(vals.iter()) {
            b.store(v.to_bits(), Ordering::Relaxed);
        }
    }
    fn clear(&self) {
        for b in self.bands.iter() {
            b.store(0.0f32.to_bits(), Ordering::Relaxed);
        }
    }
}

/// 透明包装解码源：原样转发采样，同时攒窗口算频谱
struct TapSource<S> {
    inner: S,
    spec: Arc<Spectrum>,
    fft: Arc<dyn Fft<f32>>,
    buf: Vec<f32>,
    scratch: Vec<Complex<f32>>,
    smooth: [f32; SPECTRUM_BANDS],
    sample_rate: u32,
    channels: u16,
    ch_idx: u16,
    acc: f32,
}

impl<S: Source> TapSource<S> {
    fn new(inner: S, spec: Arc<Spectrum>) -> Self {
        let mut planner = FftPlanner::<f32>::new();
        let sample_rate = inner.sample_rate();
        let channels = inner.channels().max(1);
        Self {
            inner,
            spec,
            fft: planner.plan_fft_forward(FFT_SIZE),
            buf: Vec::with_capacity(FFT_SIZE),
            scratch: vec![Complex::new(0.0, 0.0); FFT_SIZE],
            smooth: [0.0; SPECTRUM_BANDS],
            sample_rate: sample_rate.max(8000),
            channels,
            ch_idx: 0,
            acc: 0.0,
        }
    }

    fn analyze(&mut self) {
        let n = FFT_SIZE;
        for i in 0..n {
            // Hann 窗，减少频谱泄漏
            let w = 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / (n as f32 - 1.0)).cos();
            self.scratch[i] = Complex::new(self.buf[i] * w, 0.0);
        }
        self.fft.process(&mut self.scratch);

        let bin_hz = self.sample_rate as f32 / n as f32;
        let ratio = F_HI / F_LO;
        for b in 0..SPECTRUM_BANDS {
            let lo = F_LO * ratio.powf(b as f32 / SPECTRUM_BANDS as f32);
            let hi = F_LO * ratio.powf((b + 1) as f32 / SPECTRUM_BANDS as f32);
            let i0 = ((lo / bin_hz).floor() as usize).clamp(1, n / 2 - 1);
            let i1 = ((hi / bin_hz).ceil() as usize).clamp(i0 + 1, n / 2);

            let mut peak: f32 = 0.0;
            for i in i0..i1 {
                let m = self.scratch[i].norm() / (n / 2) as f32;
                if m > peak {
                    peak = m;
                }
            }
            // 转 dB 再映射到 0..1；高频略作补偿，避免整条只剩低频在动
            let db = 20.0 * (peak + 1e-7).log10();
            let tilt = 1.0 + (b as f32 / SPECTRUM_BANDS as f32) * 0.22;
            let v = (((db + 70.0) / 70.0) * tilt).clamp(0.0, 1.0);
            // 快起慢落，视觉上更像真实电平表
            self.smooth[b] = v.max(self.smooth[b] * 0.82);
        }

        let out = self.smooth;
        self.spec.store(&out);
    }
}

impl<S: Source> Iterator for TapSource<S> {
    type Item = f32;
    fn next(&mut self) -> Option<f32> {
        let s = self.inner.next()?;
        // rodio 0.21 起解码器输出 f32（-1..1），直接进 FFT
        self.acc += s;
        self.ch_idx += 1;
        if self.ch_idx >= self.channels {
            let mono = self.acc / self.channels as f32;
            self.acc = 0.0;
            self.ch_idx = 0;
            self.buf.push(mono);
            if self.buf.len() >= FFT_SIZE {
                self.analyze();
                self.buf.clear();
            }
        }
        Some(s)
    }
}

impl<S: Source> Source for TapSource<S> {
    fn current_span_len(&self) -> Option<usize> {
        self.inner.current_span_len()
    }
    fn channels(&self) -> u16 {
        self.inner.channels()
    }
    fn sample_rate(&self) -> u32 {
        self.inner.sample_rate()
    }
    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }
    fn try_seek(&mut self, pos: Duration) -> Result<(), rodio::source::SeekError> {
        self.buf.clear();
        self.ch_idx = 0;
        self.acc = 0.0;
        self.inner.try_seek(pos)
    }
}

/* ------------------------------------------------------------------ */
/* 预取：把「解码 + 拉流」搬出音频回调                                  */
/* ------------------------------------------------------------------ */

/**
 * rodio 0.20 的解码发生在 **cpal 的输出回调里**（`mixer_rx.next()` 每个样本拉一次），
 * 也就是实时线程。在线曲目的 `HttpRangeReader` 每读到一个分片边界就同步发一次 HTTP 请求——
 * 于是每 512KB 就要在实时线程上等一次网络往返，听起来就是「一顿一顿」。
 *
 * 解法：中间插一层 `PrefetchSource`。它在**普通线程**里把样本解成块、塞进环形队列，
 * 实时线程只从内存里搬。这样网络抖动只会让缓冲变浅，不会把回调卡住。
 *
 * 几个数字：
 *   · 一块 4096 采样 ≈ 46ms（44.1k 立体声）
 *   · 最多 96 块 ≈ 4.4s 的抖动余量，约 780KB 内存
 *   · 起播先攒 8 块（≈370ms）或最多等 600ms，避免第一帧就欠载
 */
const PF_BLOCK: usize = 4096;
const PF_BLOCKS: usize = 96;
const PF_PRELOAD: usize = 8;
const PF_PRELOAD_MS: u64 = 600;
/**
 * 缓冲见底时，音频回调**绝不能等待网络**。
 *
 * 以前这里留了 2ms 的 recv_timeout，欠载时每 ~4ms 就被调用一次，累计把实时
 * 回调拖住一半时间（2026-12-21 22:06 日志里预取欠载期间「像喇叭坏了一样」的
 * 破音/卡顿）。实时线程宁可立刻吐静音，也不能等任何一把锁或通道。
 */
/** 欠载后先用静音撑过这么多个采样，别让每个采样都去敲一次通道 */
const PF_HOLD: u32 = 192;
/**
 * 连续欠载多久（按墙钟）才认为流真断了、交给「曲终」逻辑。
 *
 * 2026-12-16 21:39 实锤：以前是「300 轮欠载」——每轮吐 PF_HOLD+1 个 f32 采样，
 * 44.1k 立体声下只有 **0.66 秒**（旧注释写 0.85s 也算错了）。打断后锁屏点播放，
 * 重建流 seek 到断点，目标分片从网络回来常要 1~3 秒（重新握手/TLS/队列），
 * 0.66s 就把 sink 判空 → `end short` → 同曲从断点重载 → 又 0.66s 判空，
 * 每秒断一次，最后「换一条链重取」撞上取链全失败直接停住。
 * 欠载期间本来就吐静音（渐隐到 0）撑着，不会出杂音，所以直接按秒给余量。
 */
const PF_STARVE_MAX_MS: u64 = 12_000;
/** 欠载边界的淡出/淡入时长（秒）：太短仍有咔哒，太长会削掉正常起音 */
const PF_FADE_SECS: f32 = 0.006;

enum PfCmd {
    Seek(Duration),
}

struct PrefetchSource {
    clock: MediaClock,
    rx: Receiver<(u64, Vec<f32>)>,
    cmd: Sender<PfCmd>,
    /// 当前轮次：seek 时 +1，worker 也用同一套编号，对不上的是 seek 前的残留块
    epoch: u64,
    queue: VecDeque<(u64, Vec<f32>)>,
    cur: Vec<f32>,
    idx: usize,
    sample_rate: u32,
    channels: u16,
    total: Option<Duration>,
    /// 连续欠载的起点（拿到一块就清空）；按墙钟算忍耐，见 PF_STARVE_MAX_MS
    starve_since: Option<Instant>,
    /// >0 时直接吐静音，不去碰通道（欠载后的冷却采样数）
    hold: u32,
    /**
     * 增益斜坡 0..1 —— 欠载时淡出、恢复时淡入。
     *
     * 以前欠载直接从波形跳到 0.0：样本是「非零 → 0」的硬台阶，扬声器会「啪」一声；
     * 网络抖动频繁时就是一连串咔哒，听感被描述成「滋滋的电音」。
     * 斜坡只在欠载边界动手，正常播放时恒为 1，零额外开销。
     */
    ramp: f32,
    /// 斜坡每采样步进（约 6ms 走完）
    ramp_step: f32,
    /// 最后一个输出值：淡出期间按它衰减，而不是直接归零
    last: f32,
}

impl PrefetchSource {
    fn new<S>(mut inner: S) -> Self
    where
        S: Source + Send + 'static,
    {
        let sample_rate = inner.sample_rate().max(8000);
        let channels = inner.channels().max(1);
        let total = inner.total_duration();

        let (tx, rx) = mpsc::sync_channel::<(u64, Vec<f32>)>(PF_BLOCKS);
        let (cmd_tx, cmd_rx) = mpsc::channel::<PfCmd>();

        std::thread::Builder::new()
            .name("shuyin-decode".into())
            .spawn(move || {
                let mut epoch: u64 = 0;
                'outer: loop {
                    // 先收命令（非阻塞），seek 才不会被「队列已满」憋住
                    loop {
                        match cmd_rx.try_recv() {
                            Ok(PfCmd::Seek(pos)) => {
                                epoch += 1;
                                // 失败就继续从原位解，别把整首歌弄没了
                                let _ = inner.try_seek(pos);
                            }
                            Err(mpsc::TryRecvError::Empty) => break,
                            Err(mpsc::TryRecvError::Disconnected) => break 'outer,
                        }
                    }

                    let mut block: Vec<f32> = Vec::with_capacity(PF_BLOCK);
                    for _ in 0..PF_BLOCK {
                        match inner.next() {
                            Some(s) => block.push(s),
                            None => break,
                        }
                    }
                    // 解码到尾时声卡可能还剩几秒缓冲。用同一轮次的空块标记 EOF，
                    // 保留解码器等回拖；播放真正结束后 PrefetchSource 析构会关闭命令通道。
                    let eof = block.is_empty();

                    // 逐块投递：队列满就小睡，顺便继续看命令通道
                    let mut item = Some((epoch, block));
                    loop {
                        match tx.try_send(item.take().expect("payload")) {
                            Ok(()) => break,
                            Err(mpsc::TrySendError::Full(v)) => {
                                item = Some(v);
                                std::thread::sleep(Duration::from_millis(4));
                                if let Ok(PfCmd::Seek(pos)) = cmd_rx.try_recv() {
                                    epoch += 1;
                                    let _ = inner.try_seek(pos);
                                    continue 'outer; // 旧块（包括旧的 EOF）不再入队
                                }
                            }
                            Err(mpsc::TrySendError::Disconnected(_)) => break 'outer,
                        }
                    }
                    if eof {
                        let Ok(PfCmd::Seek(pos)) = cmd_rx.recv() else { break };
                        epoch += 1;
                        let _ = inner.try_seek(pos);
                    }
                }
            })
            .ok();

        let mut me = Self {
            clock: MediaClock::new(sample_rate, channels),
            rx,
            cmd: cmd_tx,
            epoch: 0,
            queue: VecDeque::new(),
            cur: Vec::new(),
            idx: 0,
            sample_rate,
            channels,
            total,
            starve_since: None,
            hold: 0,
            ramp: 1.0,
            ramp_step: 1.0 / (sample_rate as f32 * PF_FADE_SECS).max(1.0),
            last: 0.0,
        };

        // 起播缓冲：攒够 8 块或到 600ms 就开始（本地文件基本立刻满）
        let deadline = Instant::now() + Duration::from_millis(PF_PRELOAD_MS);
        while me.queue.len() < PF_PRELOAD {
            let left = deadline.saturating_duration_since(Instant::now());
            match me.rx.recv_timeout(if left.is_zero() { Duration::from_millis(1) } else { left }) {
                Ok(v) => {
                    let eof = v.1.is_empty();
                    me.queue.push_back(v);
                    if eof { break; }
                }
                Err(_) => break,
            }
        }
        me
    }
}

impl Iterator for PrefetchSource {
    type Item = f32;

    fn next(&mut self) -> Option<f32> {
        // 欠载冷却期内不碰通道，只把上个样本按斜坡衰减掉——直接给 0 是硬台阶，会「啪」
        if self.hold > 0 {
            self.hold -= 1;
            self.ramp = (self.ramp - self.ramp_step).max(0.0);
            return Some(self.last * self.ramp);
        }
        loop {
            if self.idx < self.cur.len() {
                let s = self.cur[self.idx];
                self.idx += 1;
                self.clock.consume(self.idx == self.cur.len());
                // 从欠载恢复：几毫秒淡入，避免波形从 0 冷启动出爆音
                if self.ramp < 1.0 {
                    self.ramp = (self.ramp + self.ramp_step).min(1.0);
                    let v = s * self.ramp;
                    self.last = v;
                    return Some(v);
                }
                self.last = s;
                return Some(s);
            }
            self.cur.clear();
            self.idx = 0;

            let got = match self.queue.pop_front() {
                Some((ep, b)) => Some((ep, b)),
                None => match self.rx.try_recv() {
                    Ok(v) => Some(v),
                    Err(mpsc::TryRecvError::Disconnected) => return None,
                    Err(mpsc::TryRecvError::Empty) => {
                        /*
                         * **不要把 2ms 的 recv_timeout 放回这里**：
                         * next() 跑在 cpal 音频回调里，欠载时每 ~4ms 就被调用一次，
                         * 哪怕只睡 2ms 也会反复拖过声卡截止时间，听感就是持续破音。
                         * 没数据就立刻走下面的静音保持，等解码线程下一拍补块。
                         */
                        None
                    }
                },
            };

            match got {
                Some((ep, b)) if ep == self.epoch && b.is_empty() => {
                    // 有的适配器会多次查询结尾。保留标记直到 seek 清空队列。
                    self.queue.push_front((ep, b));
                    return None;
                }
                Some((ep, b)) if ep == self.epoch => {
                    if let Some(since) = self.starve_since.take() {
                        log_line(&format!(
                            "预取欠载恢复：等了 {}ms",
                            since.elapsed().as_millis()
                        ));
                    }
                    self.cur = b;
                }
                // seek 之前的残留块：丢掉继续要下一块
                Some(_) => continue,
                None => {
                    let started = self.starve_since.is_none();
                    let since = *self.starve_since.get_or_insert_with(Instant::now);
                    if since.elapsed() >= Duration::from_millis(PF_STARVE_MAX_MS) {
                        log_line(&format!(
                            "预取欠载 {}ms 仍无数据 -> 判流断",
                            since.elapsed().as_millis()
                        ));
                        return None; // 真的断了
                    }
                    if started {
                        log_line("预取欠载：等解码/网络数据（吐静音撑住）");
                    }
                    // 包括本次返回在内必须补完整声道帧，否则每次欠载都可能令左右声道错位。
                    let channels = u32::from(self.channels);
                    self.hold = PF_HOLD.div_ceil(channels) * channels - 1;
                    // 进入欠载：这一采样先按未衰减的斜坡吐出去，后面的 hold 分支持续降
                    return Some(self.last * self.ramp);
                }
            }
        }
    }
}

impl Source for PrefetchSource {
    fn current_span_len(&self) -> Option<usize> {
        None
    }
    fn channels(&self) -> u16 {
        self.channels
    }
    fn sample_rate(&self) -> u32 {
        self.sample_rate
    }
    fn total_duration(&self) -> Option<Duration> {
        self.total
    }
    fn try_seek(&mut self, pos: Duration) -> Result<(), rodio::source::SeekError> {
        // 丢掉已经缓冲的旧数据：worker 那边也会跟着换轮次，残留块会被序号挡掉
        self.queue.clear();
        self.cur.clear();
        self.idx = 0;
        self.starve_since = None;
        self.hold = 0;
        // 跳到新位置后从静音淡入，避免接缝处的爆音
        self.ramp = 0.0;
        self.last = 0.0;
        self.epoch += 1;
        self.clock.seek(pos);
        let _ = self.cmd.send(PfCmd::Seek(pos));
        Ok(())
    }
}

/// 播放源：本地文件，或在线曲目的直链（HTTP Range 流式读）
#[derive(Clone, Debug)]
pub enum TrackSrc {
    File(String),
    Url(String),
}
impl TrackSrc {
    fn as_str(&self) -> &str {
        match self {
            TrackSrc::File(s) | TrackSrc::Url(s) => s,
        }
    }
    fn is_remote(&self) -> bool {
        matches!(self, TrackSrc::Url(_))
    }
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerSnapshot {
    pub playing: bool,
    pub position: f64,
    pub duration: f64,
    pub volume: f64,
    pub track_path: Option<String>,
    /// 在线曲目直链（本地播放时为 None）
    pub track_url: Option<String>,
    pub index: i64,
    /// 曲终（一次性，读取后复位）
    pub ended: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_reason: Option<&'static str>,
    /// 原生自己接上了下一首时，报它接到的下标（-1 = 没有）。
    ///
    /// 前端拿它把队列下标对齐（见 PlayerProvider 的 `auto` 处理）：
    /// App 在后台时 JS 会被系统摁住，`ended` 推过去也没人接——所以
    /// 「放完自动下一首」必须由原生自己完成，前端醒来后对齐即可。
    pub auto: i64,
    /// 正在执行 seek（见 `Shared::seeking`）。前端拿到 true 时不要用 position 回写进度条
    pub seeking: bool,
    /// 播放错误（一次性，读取后复位）：格式不支持 / 文件损坏 / 设备异常
    pub error: Option<String>,
    /// 在线曲目已缓冲到的秒数（本地曲目恒为 0）。进度条画淡色第二层用
    pub buffered: f64,
    /// 预告表剩余条数。安卓的快照 payload 一直带着这个字段（前端
    /// 「pf beat 补表」靠它发现表空了）；iOS 此前没有，导致亮屏在放时
    /// 表空了前端也看不见、永远不补（2026-11-24 后台只播几首就停的帮凶之一）。
    pub pf: usize,
    /// 原生自己取链接上了下一首（后台 JS 冻住时走的那条路），报它接到的下标。
    /// 和 `auto` 的区别：`auto` 是「表里已有直链、直接接」，这个是「现场取链」。
    pub relayed: i64,
    /// 定时关闭剩余秒数（0 = 没开；「播完本曲」模式也是 0）
    pub sleep: i64,
    /// 定时关闭「播完当前这首就停」。
    ///
    /// 字段名跟安卓那条 `player://state` 保持一致（snake_case），前端一份解析
    /// 两端通吃；这个结构体整体是 camelCase，所以这里单独 rename。
    #[serde(rename = "sleep_track")]
    pub sleep_track: bool,
    /// 正在重建输出流（iOS 拔耳机 / 蓝牙改道 / 被打断后恢复）。
    ///
    /// 前端「按了播放到底响了没有」的回查据此放宽等待：重建 + 重新缓冲本来
    /// 就要好几秒，900ms 就判死会把刚起来的播放推倒重来（用户看到的正是
    /// 「点播放又自动暂停、又从头加载」）。
    pub rebuilding: bool,
    /// 用户当前是否想播放（`want_play`）。与安卓快照的 `want` 同名，
    /// 回前台对账时用它区分「原生还在等链」和「用户在锁屏上按过暂停」。
    pub want: bool,
    /// 前端交给原生、还没被后台接管的待播目标下标（-1 = 没有）。
    pub pending: i64,
}

/// 前端事先递过来的「接下来几首」直链。
///
/// 和安卓的 `next_prefetch` 是同一件事：原生手里有下一首的地址，曲终就能自己接，
/// 不用等 JS（iOS 后台会把 JS 冻住，等它接就是「放完这首就没了」）。
#[derive(Clone)]
pub struct PrefetchItem {
    pub index: usize,
    pub path: Option<String>,
    pub url: Option<String>,
    pub duration: f64,
    /// 元信息：原生接下一首时顺手把系统媒体卡片（锁屏 / 控制中心）一起更新，
    /// 否则会停在上一首的歌名上，直到用户回到 App。
    pub title: String,
    pub artist: String,
    pub album: String,
    pub cover: String,
    /// 这首收没收藏（前端递的）。
    ///
    /// 原生自己接歌时推系统卡要填这个（那颗 ♡ 是原生写的）：没有它，
    /// 用户收藏过的歌在锁屏上会被画成空心（2026-12-05 实报）。
    pub fav: bool,
    /// 这条地址是什么时候拿到的（前端递表的那一刻）。
    ///
    /// **直链有期限**：平台回的是带签名的临时地址，放一小时后照样"取得到"，
    /// 一拉就 403。后台 JS 冻着没人换表，只能靠时间判——见 `fresh()`。
    pub at: Instant,
    /// 曲目 id（`online:wy:123` / 本地曲目自带的那种）。
    ///
    /// 只为一件事：换歌推卡时拿来读**前端落盘的歌词**（见
    /// `ios_media::bind_lyrics`）。以前接歌时手里只有歌名和歌手，前端冻着
    /// 又推不了表，卡上就只剩「歌名 - 歌手」。
    pub id: String,
}

impl PrefetchItem {
    /// 表里这一项还能不能直接用。
    ///
    /// 本地文件永远有效；直链只认 [`PF_URL_TTL`] 以内的。
    /// 过期不是「这首歌不能放」，是**这条地址死了**——调用方该退回现场取链
    /// （`relay_dir` → `host.resolve`），而不是拿着它去撞 403 然后把整首跳过。
    fn fresh(&self) -> bool {
        if self.path.as_deref().is_some_and(|p| !p.is_empty()) {
            return true;
        }
        self.at.elapsed() < PF_URL_TTL
    }
}

/// 预告表里直链的保鲜期。
///
/// 2026-12-09 的日志：表是 `1796792701` 递的（JS 还在前台），之后 JS 被冻了
/// 39 分钟，曲终还用着那批地址 —— `play 失败 idx=26/27/28/29/30 remote=true:
/// 拉流失败：HTTP 403` 一口气连跳五首。十分钟足够覆盖正常的前台补表节奏，
/// 后台超过这个点就该重新问平台。
const PF_URL_TTL: Duration = Duration::from_secs(600);

pub struct Shared {
    pub playing: AtomicBool,
    pub position_base: Mutex<f64>,
    pub started_at: Mutex<Option<Instant>>,
    /// 回调消费的有效解码样本位置。补零只推动输出计数，不推进歌词和断点。
    media_position: Mutex<Arc<AtomicU64>>,
    media_moving: AtomicBool,
    sleep_stopped: AtomicBool,
    /// 最近的可靠采样与采样时刻，只有显示用的 current_position 会插值。
    pub played: Mutex<(f64, Instant)>,
    pub duration: Mutex<f64>,
    pub volume: Mutex<f32>,
    pub track: Mutex<Option<String>>,
    /// 当前曲目是否在线直链（Seek 重载时要用不同的加载方式）
    pub remote: AtomicBool,
    pub index: AtomicUsize,
    pub ended: AtomicBool,
    /// 原生自动接上下一首时记下的下标（-1 = 没有，见 PlayerSnapshot::auto）
    pub auto: AtomicI64,
    /// 前端递来的预告表（FIFO）：曲终就取队头自己放
    pub prefetch: Mutex<VecDeque<PrefetchItem>>,
    prefetch_changed: std::sync::Condvar,
    /// 这张预告表是**从哪个下标算起**的（`next_prefetch` 递过来的 base）。
    ///
    /// 为什么必须有：表是 FIFO，原生曲终无脑取队头。用户连着点了两下「下一首」
    /// 之后队列已经在第 8 首，而表还是从第 5 首算的 `[6,7,8,9]`——队头 6 一取，
    /// 用户听到的就是「自动切到**前面**那首去了」（2026-11-24 反馈）。
    /// 表里每一项都带 `index`，但光看 index 判断不出「这是不是接着这首的下一首」
    /// （随机播放的顺序由前端算，原生猜不出来）。所以记下起点：
    /// 起点对不上时，必须在表里找到下标和音频来源都匹配的当前曲，才能继续用后面的条目。
    pub pf_base: AtomicUsize,
    /// seek 进行中。
    ///
    /// `Cmd::Seek` 要在音频线程里排队，处理前 `position_base` 还是旧值，
    /// 前端若把这个值回写到进度条，就会「先弹回原处、再跳到你点的地方」。
    /// 用这个标志让前端明确知道「现在的位置不可信」。
    pub seeking: AtomicBool,
    pub error: Mutex<Option<String>>,
    pub spectrum: Arc<Spectrum>,
    pub fx: Arc<FxParams>,
    /// 在线曲目：直链总字节数（0 = 本地或未知）
    pub buf_total: AtomicU64,
    /// 在线曲目：已取到的字节前沿（HttpRangeReader 的 Arc 把手）。
    /// load_remote 时会整体换把柄，用 Mutex 包一层（每 250ms 才读一次，锁开销可忽略）
    pub buf_fetched: Mutex<Arc<AtomicU64>>,
    /// 原生音源宿主（内嵌 QuickJS 跑音源脚本）。启动时注入，注入不了就永远为空。
    pub host: OnceLock<Arc<crate::srchost::ScriptHost>>,
    /// 前端递来的「接下来能播的歌 + 取链原料 + 音源脚本清单」。
    /// 直链表（`prefetch`）空了的兜底：原生自己现场取链。
    pub chain: Mutex<crate::srchost::ChainPayload>,
    /// 每次「开始加载某一首」递增。后台取链线程回来时拿它对表，
    /// 期间用户已经点了别的歌就丢弃这次结果（不许迟到的那首把新歌顶掉）。
    pub load_gen: AtomicU64,
    /// 前端递来的「用户意图代号」（`bridge.playUrl(..., epoch)`）里**最大的那个**。
    ///
    /// 连点「下一首」时前端会连着下发好几条 `play_url`，而每条都要在音频线程里
    /// 建一次 HTTP 流（等首包，几百毫秒到几秒）。排在后面的命令要等前面的
    /// `attach` 全部跑完才轮到自己——2026-12-03 21:00 的日志正是这个样子：
    /// 13 秒里点了 9 次下一首，队列下标已经到第 9 首，原生却还停在第一首
    /// 的 1.942 秒，一直没声音（用户说的「切了但不播」）。
    ///
    /// 有了这个值，被后来者顶掉的 `Play` 一进循环就自己作废，不再白等一次建流。
    /// 前端早就在传 `epoch`（`bridge.playUrl` 的注释写着「原生拿它丢弃迟到的加载」），
    /// 只是这边一直没接。
    pub latest_epoch: AtomicU64,
    /// 前端最近一次「重新开始计数」的时刻（墙钟毫秒，0 = 没重置过）。
    ///
    /// WebView 会自己重载（iOS 后台内存回收、页面刷新），而 Rust 进程一直活着。
    /// 重载之后前端那个 `epochRef` 从 1 数起，原生的 `latest_epoch` 却还停在 6/26——
    /// 于是**新会话的每一次加载都在它自己的 `if epoch < latest` 里被丢掉**：
    /// 用户点了歌没声音、索引被「帧兜底」拉回旧曲，看着就是「点了没反应还自动跳歌」。
    /// 2026-12-10 日志：`play skipped idx=7 ep=4 < latest=6`，13:03 点了两次才唱上。
    ///
    /// 重置之后留一个短窗（[`EPOCH_RESET_GRACE_MS`]）不做比较：前端先发的 `play`
    /// 有可能比 `player_epoch_reset` 先到（两条命令走不同的 IPC 通道，顺序不保证）。
    pub epoch_reset_at: AtomicU64,
    /// 原生现场取链接上的下标（一次性，前端对齐队列用；-1 = 没有）
    pub relayed: AtomicI64,
    /// 音频线程手里有没有播放器（`sink`）。
    ///
    /// 前端点「播放」时要判断「一个 resume 能不能救回来」：`sink` 已经不在了
    /// （被 Stop 收掉 / 上一轮加载失败）时 resume 是**静默空操作**，界面转一圈
    /// 又回到暂停。把这个状态直接答给前端，它就能当场决定要不要重新加载，
    /// 而不是等 900ms 的回查超时再推倒重来（用户听到的就是「咔一下、转圈、又从头放」）。
    pub has_sink: AtomicBool,
    /// 同一代只排一次重试。旧的等待线程不能拦住新一轮接歌。
    retry_generation: AtomicU64,
    /// iOS：音频会话被别的 App / 来电打断过，输出流（AudioUnit）已被系统停用。
    ///
    /// cpal 0.16 的 iOS host 根本不监听 AVAudioSession 中断，rodio 的
    /// `Sink.play()` 又只改内部静音标志——所以打断之后 `sink.play()` 不会
    /// 重新启动 AudioUnit，用户看到的是「界面在播、一点声没有」，点暂停/播放
    /// 都在同一条死的 AudioUnit 上打转，只有重启应用（重建 stream）才能恢复。
    /// 这里记一笔，让下一次 resume 走重建输出流，而不是在死流上空转。
    pub audio_interrupted: AtomicBool,
    /// iOS：**这一次打断是什么时候开始的**（Unix 毫秒，0 = 没有待恢复的打断）。
    ///
    /// 为什么需要它（2026-12-08 用户报「打断之后放一段时间，锁屏歌词不动、卡也
    /// 慢慢没了」）：蓝牙断开 / 别人抢音频这类中断，iOS **只发 Began 不发
    /// Ended**——日志里 4 次 `interruption: began`、0 次 `ended`，位置停在
    /// 209 秒整整 9 分钟。恢复逻辑全写在 Ended 分支里，于是永远等不到。
    ///
    /// 记下开始时刻，250ms 心跳就能当看门狗：等够几秒之后自己试着把会话要回来，
    /// 要到了就按 `interrupt_resume` 决定恢复播放还是只把卡 claim 回来。
    pub interrupt_at: AtomicU64,
    /// iOS：看门狗上一次尝试恢复的时刻（Unix 毫秒），用来做「每 2 秒试一次」的节流。
    pub interrupt_try_at: AtomicU64,
    /// 只允许中断前仍在播放的同一首恢复。用户操作会使已排队的恢复失效。
    recovery_id: AtomicU64,
    interrupt_resume: Mutex<Option<RecoveryTicket>>,
    /// iOS：**这一轮「被打断 → 自己接回来 → 又被打断」已经反复几次**。
    ///
    /// 2026-12-13 用户报「打开抖音，我们的音乐被打断两三次就自己停了」。日志里
    /// 是这么一串：`interruption: began was_playing=true`（抖音起播）→ 看门狗
    /// 2.5 秒后问「别家还在放吗」，抖音冷启动那几秒 `isOtherAudioPlaying` 还是
    /// false → 我们把会话抢回来、重建流、接着播 → 抖音出声，系统又把我们踢掉 →
    /// 再抢再被踢。第三轮那条重建出来的流只吐了 1 秒就 EOF，接着换链又超时，
    /// 于是彻底停住。
    ///
    /// 抢回别人的音频本来就不是我们该做的事（iOS 上同时只能有一个 app 出声）。
    /// 记着次数：同一轮里被打断第 2 次就不再自动接回，把暂停态摆正等用户自己按。
    pub interrupt_streak: AtomicU32,
    /// iOS：上一次「看门狗成功恢复播放」的时刻（Unix 毫秒，0 = 还没恢复过）。
    ///
    /// 和 `interrupt_streak` 一起用：距上次恢复 90 秒内又被打断，算同一轮拉锯；
    /// 隔得久了是新的一轮（比如半小时后接了个电话），计数从头来。
    pub interrupt_recovered_at: AtomicU64,
    /// 用户最后一次按「暂停」的时刻。
    ///
    /// 只给「加载失败后的延时兜底」用：试听片段判失败后原生会等几秒，看前端
    /// 能不能换源救回来；这几秒里用户要是按了暂停，就绝不能到点自己开播
    /// （他刚说了「别放了」，播放器自作主张往下跳是最糟的体验）。
    pub pause_at: Mutex<Option<Instant>>,
    /// 前端 JavaScript 最近一次「还活着」的证据（`player_state` 被调用的时刻）。
    ///
    /// 桌面窗口被收起 / iOS 切后台时 WKWebView 的 JS 会被系统冻住，前端那套
    /// 「换源重试」一步都跑不了。试听片段判失败后原生要决定「再等一会儿让它换源」
    /// 还是「立刻接下一首」——看门狗每 2 秒轮询一次 `player_state`，这个时刻就是
    /// 判断 JS 是否还在跑最直接的凭据（不用新加心跳接口）。
    pub js_at: Mutex<Option<Instant>>,
    /// 当前这首的播放源。
    ///
    /// 只给「短曲终自愈」用：流被服务端提前掐断（元数据 254 秒、5 秒就 EOF）时，
    /// 要拿同一个源从断点重开一次，不能干等着换源（后台换源可能几分钟才回来）。
    pub cur_src: Mutex<Option<TrackSrc>>,
    /// 短曲终记账：`(下标, 连续次数)`。同一首连断两次就认作真曲终，避免死循环。
    pub short_end: Mutex<(usize, u32)>,
    /// 曲终接歌的「静默保活」截止时刻（Unix 毫秒，0 = 没在保活）。
    ///
    /// iOS 一旦没有音频输出就把整个进程挂起，后台接歌的取链线程和看门狗**全被冻住**，
    /// 直到用户亮屏才一起醒来（2026-12-04 13:00 日志：静默 43 分钟）。
    /// 所以曲终先不停 AudioUnit，让它空转静音把进程吊住；到点还不成就收手。
    pub hold_until: AtomicU64,
    /// 用户暂停后的「暂停态补推」截止时刻（Unix 毫秒，0 = 没在补推）。
    ///
    /// 2026-12-05 起**不再靠静音渲染保活**：系统「正在播放」卡的键看的是
    /// 真实音频输出，静音渲染会让它把暂停画成 ⏸「正在播放」，与真值相反。
    /// 暂停时停掉 AudioUnit、只保持 `AVAudioSession` active，卡上的键才是 ▶。
    ///
    /// 这个截止时刻仍有用：App 还没被系统挂起的那几秒里，250ms 对表线程
    /// 看到 `holding_pause()` 就隔几秒补推一次暂停态，把「刚停输出」这一刻
    /// 系统可能做出的错误推断纠回来（见 `lib.rs`）。真被挂起后由系统保留
    /// 暂停的 Now Playing，点播放时再唤醒 App。
    pub pause_hold_until: AtomicU64,
    /// 用户当前**想不想播放**（`Play` 置 true，`Pause` / `Stop` 置 false）。
    ///
    /// 为什么要单独记：`playing` 只表示「现在真的有声音」，而「接歌中 / 建流中 /
    /// 拉流失败重试中」这些窗口里 `playing` 是 false、用户却明明想听。
    /// 2026-12-04 16:00 日志就是栽在这里：`end idx=15` → 自动接第 16 首 →
    /// `拉流失败：HTTP 403` → 这一刻既没声音、`hold_until` 又刚被「新的一首接上」
    /// 清成 0 → iOS 半分钟内挂起进程 → **397 秒零日志**，relay 的 400 秒
    /// 全花在被冻住上，用户看到的就是「播一会就停」。
    ///
    /// 有了它，保活由「事件」变成「状态」：只要还想播、又没出声，就吊着不放。
    pub want_play: AtomicBool,
    /// 这一轮「想播但没声」的保活额度已经用完了（到点收手过）。
    ///
    /// 防止 tick 到点收手之后下一拍立刻又开一轮 —— 那就成了永不松手的死循环，
    /// 后台空耗电。只有新的 `Play`（用户/队列又往前走了一首）才重新给额度。
    pub hold_spent: AtomicBool,
    /// 当前 cpal 输出流是「在跑」还是「被我们停了」。
    ///
    /// iOS 上重新开保活时要知道需不需要 `play_stream()`：流本来就跑着还去
    /// play 一次属多余动作（cpal 内部虽多半幂等，但没必要踩），
    /// 停过则必须拉起来，否则保活只是「一个没人消费的 sink」。
    pub stream_running: AtomicBool,
    /// App 当前是否在后台（iOS 用；由 `UIApplicationDidEnterBackground` 通知写）。
    ///
    /// 只用于判断「现在是不是后台暂停」：
    /// · 前台暂停 → 真停 AudioUnit（用户就看着 App，锁屏卡没有意义）；
    /// · 后台暂停（锁屏卡 / 耳机线控 / 控制中心）→ 同样停 AudioUnit，
    ///   但记下 `pause_hold_until`，让对表线程补推暂停态。**不再静音保活**，
    ///   否则系统会把卡片推断成「正在播放」。
    /// 另外「前台暂停后锁屏离开」由 `Cmd::HoldPause` 补记（见 smtc 的 App 状态观察）。
    pub app_bg: AtomicBool,
    /// 输出口变过（拔耳机 / 蓝牙断开 / 重新接上），而且**还没重建过输出流**。
    ///
    /// 由 250ms 心跳轮询 `AVAudioSession.currentRoute` 置位（见 `smtc::route_flap`），
    /// `resume()` 看到它就重建流。
    ///
    /// 为什么要这个记号：拔耳机之后 iOS 会把 AudioUnit 停掉/改道，而 cpal 那边
    /// `stream.playing` 仍是 true —— 我们调 `play_stream()` 是**幂等空操作**，
    /// `sink.play()` 照样让进度往前走，用户看到的却是「锁屏显示在播、一点声没有」
    /// （2026-12-05 用户实测）。重建流（= 重启应用做的那件事）是唯一可靠解法。
    pub route_flapped: AtomicBool,
    /// 最近一次**重建输出流**的时刻（Unix 毫秒，0 = 没重建过）。
    ///
    /// 重建流（拔耳机 / 蓝牙改道 / 恢复播放时发现流是死的）会重配音频会话，
    /// iOS 会为此发一条「会话被打断」的中断通知——**那是我们自己引起的**。
    /// 中断处理那条路会 `pause_now()` 真停输出，于是「点播放 → 重建 → 被自己的
    /// 中断停掉 → 前端判定 resume 死了 → 重新加载 → 又是 master 全量下载」，
    /// 用户看到的就是「点播放又自动暂停，反反复复」（2026-12-06 实报：
    /// 「山风山风等等我」那首点了播放自动暂停，循环好几次）。
    ///
    /// 重建窗口内来的中断**不算数**：不暂停、不标记「被打断」。
    pub rebuild_at: AtomicU64,
    /// 此刻正在重建输出流（见 [`Shared::rebuild_at`]）。
    ///
    /// 和 `rebuild_at` 分开：这里要的是「精确的进行中」，中断观察据此忽略
    /// 自己引起的那一下；`rebuild_at` 留给前端的状态帧放宽判死窗口。
    pub rebuilding: AtomicBool,
    /// 最近一次**锁屏上一曲/下一曲**已经切向哪一首（`usize::MAX` = 没有挂起）。
    ///
    /// 卡上的歌名现在会**立刻**换成目标曲（用户报「不马上换信息就像没点成功」），
    /// 但引擎还在放上一首，`sh.index` 还没动。这期间用户再按一次下一曲，
    /// 不能还从旧下标算，否则两下只前进一首、中间那首被跳过。
    pub relay_target: AtomicUsize,
    /// 仅自动接歌连续失败时，记住最后失败的位置。后续检查范围固定，失败不移动它。
    pub relay_cursor: AtomicUsize,
    /// 当前有几条 relay 取链线程还在飞（0 = 没有）。
    ///
    /// 8 秒看门狗原来不管 relay 死活就立 `ended`，前端一看立刻 `advance` +
    /// `startLoad`，和原生同时取链——日志里 9 秒预算还没回来，8 秒就抢跑了。
    /// 有了这个计数，看门狗只在「确实没有 relay 在跑」时才交棒。
    pub relay_inflight: AtomicUsize,
    /// 这一轮「取链全废 → 等一会儿再试」已经排过几轮（跨轮次持久）。
    ///
    /// 以前 `relay_retrying` 每轮结束都复位，`relay_retry_later` 的
    /// 12×30s / 6×15s 预算形同虚设：`relay_dir` 一起线程就返回 true，
    /// 循环立刻 break，失败后再排下一轮，永远试不完。这个计数让「试满就停」
    /// 真的生效，避免后台无限打平台。
    pub relay_rounds: AtomicUsize,
    /// 后台 relay 全失败后正在等自愈（取链线程在飞 / 15~30 秒重试间隙）。
    ///
    /// 和 `pause_at`（用户明确按暂停）严格分开：
    ///   · 系统打断让我们「让路」停输出（`Cmd::Pause{hold:false}`）时，
    ///     用户并没有说别放，自愈必须继续；
    ///   · 别的 App 让出音频后（中断结束 / 看门狗收到会话），要靠它决定
    ///     要不要重新拉起静默保活，否则 iOS 会把进程挂起、重试线程跟着冻死
    ///     （2026-12-21 日志：让路暂停写了 `pause_at` 直接杀掉自愈，静音 42 分钟）。
    pub relay_waiting: AtomicBool,
    /// 前端在线取链期间点名的待播目标（下标；`usize::MAX` = 无）。
    ///
    /// 为什么需要它（2026-12-25 反馈「切换歌单播放，立马锁屏，然后音乐加载不出来」）：
    /// 前端 `startLoad` 要先 `resolvePlayUrl`（1~11 秒）才 `play_url`。用户在取链
    /// 期间锁屏，WKWebView 的 JS 立刻被系统冻住，那个 promise 和它的回调一起挂在
    /// 半空；原生虽然手里有整张原料链，却只知道「上一首」的下标，不知道用户点的是
    /// 哪一首，于是后台只能空等，回前台时旧 promise 才 reject → 直接 loadfail/跳歌。
    /// 现在前端在取链前同步把目标下标、代号、意图交给原生，后台由音频线程接力。
    pub pending_target: AtomicUsize,
    /// 点名时的前端意图代号（旧代号不能覆盖新点名 / 新 Play）。
    pub pending_epoch: AtomicU64,
    /// 点名时用户是否要出声（`autoplay && !autoCancel`）。
    /// false = 只准备不出声（例如暂停态/恢复态预加载），后台绝不自动接管。
    pub pending_want: AtomicBool,
    /// 点名曲目的前端 id（`online:平台:…` / 本地 id）。新链里同下标但不同 id
    /// 说明是换了队列的旧表，不能按那一项去播（宁可等新链）。
    pub pending_id: Mutex<String>,
    /// 点名时刻（Unix 毫秒）。
    pub pending_at: AtomicU64,
    /// 下次允许尝试后台接管的时刻（Unix 毫秒；0 = 立即）。
    pub pending_try_at: AtomicU64,
    /// 最近播过的那几首的音源（index → 直链/本地路径），给锁屏「上一曲」用。
    ///
    /// 上一曲的目标歌刚刚还在响，它那条地址我们已经拿到过（预告表递来的，
    /// 或原生自己现场取的链）。记一份，上一曲就能**立刻**切过去——不必再等一次
    /// 取链（真机上能等 9 秒，用户看着像没点成功：2026-12-06 实报）。
    pub recent_src: Mutex<Vec<(usize, TrackSrc)>>,
    /// 「同一首换源重取」的节流：下标 + 时刻。
    ///
    /// 403 / 401 是**这条链接死了**，不是这首歌没有（网易那条免登录直链过期后
    /// 就回 403）。整首跳过太亏：重新问一次平台，拿到的往往是另一台 CDN 的地址。
    /// 但同一首不能无限重取——403 → 重取 → 403 会打转，所以两分钟内只许一次，
    /// 再来就老实往下接一首。
    pub rebind_at: Mutex<Option<(usize, Instant)>>,
    /// 后台 relay 自愈期间最近一次清空音源熔断冷却的时刻（墙钟毫秒，0 = 还没清过）。
    ///
    /// `srchost::health` 里连续网络失败会熔断 5~30 分钟；自愈需要给死源恢复的机会，
    /// 但以前每 15 秒一轮都无条件 `reset_all()`，两个死聚合源每轮都被重新放出来
    /// 烧满 12 秒预算（2026-12-21 日志里 18 首每首都是这样）。这里按时间节流，
    /// 既能让恢复的源在几分钟内被重新探测，又不会每轮都重新踩雷。
    pub health_clear_at: AtomicU64,
    /// 连续几首「没能出声」（原生自动接歌那条路）。成功起播就清零。
    ///
    /// 三首连着放不出来，基本不是三首歌同时坏了，而是网断了 / 音源全挂了。
    /// 这时候**绝不能继续往后跳**：后台没人看着，一路跳下去会把整张歌单吃光——
    /// 2026-12-09 那次断网一分多钟，`end idx=25` 之后连着 `play 失败` 26~30，
    /// 五首歌一次都没响过就从队列里过去了。
    pub dead_streak: AtomicUsize,
}

impl Default for Shared {
    fn default() -> Self {
        Self {
            playing: AtomicBool::new(false),
            position_base: Mutex::new(0.0),
            media_position: Mutex::new(Arc::new(AtomicU64::new(0))),
            media_moving: AtomicBool::new(false),
            sleep_stopped: AtomicBool::new(false),
            started_at: Mutex::new(None),
            played: Mutex::new((0.0, Instant::now())),
            duration: Mutex::new(0.0),
            volume: Mutex::new(0.8),
            track: Mutex::new(None),
            remote: AtomicBool::new(false),
            index: AtomicUsize::new(usize::MAX),
            ended: AtomicBool::new(false),
            auto: AtomicI64::new(-1),
            prefetch: Mutex::new(VecDeque::new()),
            prefetch_changed: std::sync::Condvar::new(),
            pf_base: AtomicUsize::new(usize::MAX),
            seeking: AtomicBool::new(false),
            error: Mutex::new(None),
            spectrum: Arc::new(Spectrum::default()),
            fx: Arc::new(FxParams::default()),
            buf_total: AtomicU64::new(0),
            buf_fetched: Mutex::new(Arc::new(AtomicU64::new(0))),
            host: OnceLock::new(),
            chain: Mutex::new(crate::srchost::ChainPayload::default()),
            load_gen: AtomicU64::new(0),
            latest_epoch: AtomicU64::new(0),
            epoch_reset_at: AtomicU64::new(0),
            relayed: AtomicI64::new(-1),
            has_sink: AtomicBool::new(false),
            retry_generation: AtomicU64::new(u64::MAX),
            relay_waiting: AtomicBool::new(false),
            pending_target: AtomicUsize::new(usize::MAX),
            pending_epoch: AtomicU64::new(0),
            pending_want: AtomicBool::new(false),
            pending_id: Mutex::new(String::new()),
            pending_at: AtomicU64::new(0),
            pending_try_at: AtomicU64::new(0),
            audio_interrupted: AtomicBool::new(false),
            interrupt_at: AtomicU64::new(0),
            interrupt_try_at: AtomicU64::new(0),
            recovery_id: AtomicU64::new(0),
            interrupt_resume: Mutex::new(None),
            interrupt_streak: AtomicU32::new(0),
            interrupt_recovered_at: AtomicU64::new(0),
            pause_at: Mutex::new(None),
            js_at: Mutex::new(None),
            cur_src: Mutex::new(None),
            short_end: Mutex::new((usize::MAX, 0)),
            hold_until: AtomicU64::new(0),
            pause_hold_until: AtomicU64::new(0),
            want_play: AtomicBool::new(false),
            hold_spent: AtomicBool::new(false),
            stream_running: AtomicBool::new(true),
            app_bg: AtomicBool::new(false),
            route_flapped: AtomicBool::new(false),
            rebuild_at: AtomicU64::new(0),
            rebuilding: AtomicBool::new(false),
            relay_target: AtomicUsize::new(usize::MAX),
            relay_cursor: AtomicUsize::new(usize::MAX),
            relay_inflight: AtomicUsize::new(0),
            relay_rounds: AtomicUsize::new(0),
            recent_src: Mutex::new(Vec::new()),
            rebind_at: Mutex::new(None),
            health_clear_at: AtomicU64::new(0),
            dead_streak: AtomicUsize::new(0),
        }
    }
}

/// 重建输出流时的「进行中」标记，离开作用域自动清掉。
///
/// 音频线程里 `RebuildStream` 那条分支有很多出口（没有当前曲目、加载失败、
/// 解码器 panic……），手写每条 `store(false)` 漏一个就永远停在「正在重建」，
/// 之后所有真中断都会被忽略。RAII 最稳。
struct RebuildGuard<'a>(&'a AtomicBool);
impl Drop for RebuildGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// relay 取链线程的「在飞」计数守卫：任何出口（正常回来 / 提前作废 / panic）
/// 都保证把 `relay_inflight` 减回去，否则 8 秒看门狗会永远以为还有 relay 在跑。
struct RelayGuard(Arc<Shared>);
impl Drop for RelayGuard {
    fn drop(&mut self) {
        self.0.relay_inflight.fetch_sub(1, Ordering::SeqCst);
    }
}

/// load_gen 区分同一位置换源或重载，id 还覆盖暂停、停止和下一次中断。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct RecoveryTicket {
    id: u64,
    load: u64,
    index: usize,
}

impl Shared {
    fn recovery_ticket(&self) -> RecoveryTicket {
        RecoveryTicket {
            id: self.recovery_id.load(Ordering::SeqCst),
            load: self.load_gen.load(Ordering::SeqCst),
            index: self.index.load(Ordering::SeqCst),
        }
    }

    fn can_recover(&self, ticket: RecoveryTicket) -> bool {
        ticket == self.recovery_ticket()
            && ticket.index != usize::MAX
            && self.pending_target.load(Ordering::SeqCst) == usize::MAX
            && self.relay_target.load(Ordering::SeqCst) == usize::MAX
    }

    fn cancel_recovery(&self) {
        self.recovery_id.fetch_add(1, Ordering::SeqCst);
        self.interrupt_resume.lock().unwrap_or_else(|e| e.into_inner()).take();
        self.interrupt_at.store(0, Ordering::SeqCst);
        self.interrupt_try_at.store(0, Ordering::SeqCst);
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RebuildCause {
    Manual,
    Interruption,
    Stall,
}

enum Cmd {
    Play {
        src: TrackSrc,
        index: usize,
        duration_hint: f64,
        /// 从第几秒开始（恢复上次播放进度用）
        start_at: f64,
        /// 加载后是否立刻播放；false 时停在 start_at，等用户点播放
        autoplay: bool,
        /// 前端这一轮的意图代号（0 = 没有代号，照旧执行）。
        /// 比 `Shared::latest_epoch` 小 = 已经被后来的点击顶掉，直接跳过。
        epoch: u64,
        /// 曲终与断流恢复在音频线程排队，暂停后不能再接旧歌。
        continuation: Option<RecoveryTicket>,
    },
    /// `hold` = 用户主动按的暂停（停输出、保留暂停的卡，见 `Cmd::Pause` 的处理）；
    /// false = 让路（来电/别的 App 抢会话/定时关闭/停止），同样停 AudioUnit。
    Pause { hold: bool },
    /// 换歌取链这几秒：**先把上一首停住**，别让「卡上是新歌、耳朵里还是旧歌」。
    ///
    /// 2026-12-06 用户实报：锁屏点上一曲/下一曲，歌曲信息当场换了，声音还停在
    /// 上一首，过了好几秒才切。以前是「卡等声音一起换」，为的是信息对得上；
    /// 现在为了立刻有反馈改成「按下去就换卡」，旧歌就必须同步闭嘴——不然用户
    /// 听到的是「点了没反应」的另一种版本：信息动了，声音没动。
    ///
    /// 和 `Pause` 的区别：这不是用户按的暂停，**不写 `pause_at` / `want_play`**，
    /// 取到链后 `Cmd::Play` 会直接接上；位置/时长按目标曲先归零，卡上的进度
    /// 不会带着上一首的秒数（`mark_pending` 再挡一道心跳回写）。
    HaltForSwitch { duration_hint: f64 },
    /// iOS：App 刚进后台、而当前是「用户暂停」状态 → 记一笔暂停态补推。
    ///
    /// 不再拉静音保活（静音渲染会让系统把卡画成「正在播放」）。
    HoldPause,
    /// iOS：中断结束 / 别的 App 让出音频，而 relay 还在等自愈 → 重新续上静默保活。
    ///
    /// 只续输出，不 `Resume` 旧 sink（旧歌已经停掉，放出来就是错歌）；
    /// 取链重试由 `relay_retry_later` 线程照常继续。
    RearmRelayHold,
    Resume,
    Stop,
    /// 仅当用户意图和目标曲目仍匹配，才从最后的有效音频位置重建。
    RebuildStream { ticket: RecoveryTicket, start_at: f64, cause: RebuildCause },
    Seek(f64),
    SetVolume(f32),
}

pub struct Player {
    tx: Sender<Cmd>,
    pub shared: Arc<Shared>,
}

impl Player {
    /// 前端（WebView）重载后重新开始计数：把「最新代号」清零。
    ///
    /// 为什么需要（2026-12-10 日志）：WebView 会在 iOS 后台被整页重载
    /// （`boot.html` / `boot.js` 又打了一遍，而原生 `boot v…` 只有一条），
    /// 前端的 `epochRef` 从 1 重新数，原生的 `latest_epoch` 还停在 6 / 26。
    /// 接下来每一次 `play` 都满足 `epoch < latest` 被当成「迟到的旧请求」丢掉：
    /// 用户点歌没声音、索引被兜底拉回旧曲——就是「点了没反应、还自己跳歌」。
    ///
    /// 旧前端已经随重载一起死了，**不可能**还有它在飞的请求，所以清零是安全的。
    pub fn reset_epoch(&self) {
        self.shared.latest_epoch.store(0, Ordering::SeqCst);
        self.shared.epoch_reset_at.store(now_ms(), Ordering::SeqCst);
    }

    pub fn new() -> Result<Player, String> {
        let shared = Arc::new(Shared::default());
        let (tx, rx) = mpsc::channel::<Cmd>();
        let sh = shared.clone();
        /* 原生自动接下一首要往自己这条通道里塞一条 Play（见下面的曲终检测） */
        let tx_self = tx.clone();

        std::thread::spawn(move || {
            /*
             * 建流失败**必须重试，不能让线程死掉**（2026-12-17 10:59 实锤）：
             *
             * iOS 杀掉挂起进程后重启的那次冷启动（日志同秒 `setActive 失败：
             * Session activation failed`），`open_default_stream()` 失败 →
             * 线程 `return` → rx drop → 此后**每一次** `play_url` 都报
             * 「sending on a closed channel」，前端 salvage 把它当「这首歌没货」
             * 一秒一首连环 skip 了 26 首，整片歌从没播过 —— 用户看到的
             * 「放着放着就停了」。取链全是好的（pick 正常），死的只是输出。
             *
             * 所以这里永不放弃：前 10 次 3 秒一试，之后 15 秒一试。
             * rx 活着，通道就永远不关；session 恢复后总能建成。
             * 每次失败都要 log_line 留痕——以前只 eprintln，日志里一行都没有，
             * 只能靠「closed channel」倒推。
             */
            let mut stream = None;
            for attempt in 1u32.. {
                match OutputStreamBuilder::open_default_stream() {
                    Ok(v) => {
                        stream = Some(v);
                        break;
                    }
                    Err(e) => {
                        log_line(&format!(
                            "音频输出初始化失败(第{attempt}次)：{e}，{}秒后重试",
                            if attempt < 10 { 3 } else { 15 }
                        ));
                        std::thread::sleep(Duration::from_secs(if attempt < 10 { 3 } else { 15 }));
                    }
                }
            }
            let mut stream = stream.expect("建流循环只在成功后 break");
            // stream 必须活在线程内；drop 日志别往 stderr 刷（后台应用看着像出错）
            stream.log_on_drop(false);
            /*
             * iOS 冷启动：rodio 的 `open_default_stream()` 内部会立刻 `stream.play()`，
             * cpal 的 iOS host 建流时又把 `playing` 标成 true——哪怕 mixer 里一帧样本
             * 都没有，AudioUnit 仍在实际渲染静音。系统「正在播放」卡的按钮看的是
             * **真实音频输出**（SFBAudioEngine#344 同款），于是用户刚打开应用、还没
             * 点播放，灵动岛就画成 ⏸「正在播放」（2026-12-02 实报）。
             *
             * 建完流立刻停掉硬件；后面要 seek / 起播的各条路径已经全部显式
             * `play_stream()`（见 Cmd::Play / Resume / RebuildStream / Seek）。
             * 只停 iOS：桌面端没有这些显式拉起点，误停会导致 WASAPI 永远不出声。
             */
            #[cfg(target_os = "ios")]
            {
                if let Err(e) = stream.pause_stream() {
                    eprintln!("[audio] 启动时停住 AudioUnit 失败：{e}");
                }
                /* 硬件确实停了：记号必须跟着改，否则后面的保活会以为流还在跑 */
                sh.stream_running.store(false, Ordering::SeqCst);
            }
            // 输出配置写日志：远程桌面/虚拟声卡下出现杂音时，先看这里的采样率/声道/缓冲
            {
                let c = stream.config();
                eprintln!(
                    "[audio] 输出 {}Hz {}ch {:?} buffer={:?}",
                    c.sample_rate(),
                    c.channel_count(),
                    c.sample_format(),
                    c.buffer_size()
                );
            }
            // Mixer 是 Arc 克隆体，可以随意传给 load/load_remote。
            // mut：iOS 音频被打断后要重建 stream，mixer 随新 stream 一起换掉。
            let mut mixer = stream.mixer().clone();
            let mut sink: Option<Sink> = None;
            let mut last_tick = Instant::now();
            let pos_log = cfg!(target_os = "ios") || std::env::var("SHUYIN_POS_LOG").is_ok();
            let mut pos_log_at = Instant::now();
            let mut watch = OutputWatch::default();

            loop {
                /*
                 * 曲终「静默保活」到点收手（来龙去脉见 Ended 分支里的 HOLD_MS 注释）。
                 *
                 * 挂在每 200ms 一次的 tick 上就够了：不用另起线程，也不会漏。
                 * 只要还有歌在播（`playing`）就不清——保活只管「没有声音可放」的窗口。
                 */
                #[cfg(target_os = "ios")]
                {
                    let until = sh.hold_until.load(Ordering::SeqCst);
                    if until > 0 && now_ms() >= until && !sh.playing.load(Ordering::SeqCst) {
                        sh.hold_until.store(0, Ordering::SeqCst);
                        /* 额度用完了：别再让下面的状态式保活立刻重开一轮 */
                        sh.hold_spent.store(true, Ordering::SeqCst);
                        let _ = stream.pause_stream();
                        sh.stream_running.store(false, Ordering::SeqCst);
                        sh.ended.store(true, Ordering::SeqCst);
                        log_line(&format!(
                            "end: 静默保活 {}s 到点没接上 -> 停输出交给前端",
                            HOLD_MS / 1000
                        ));
                    }
                    /*
                     * ---- 状态式保活：想播、但没声、又在后台 ----
                     *
                     * 曲终那条只是「事件」：正常放完 → 接下一首。可真正把进程冻住的
                     * 是**接歌失败**的窗口（拉流 403、取链全挂、还在重试），
                     * 那时候 `ended` 早就不成立了，用户却还等着听（2026-12-04 16:00
                     * 的 397 秒静默就是这么来的）。所以这里无条件兜住：
                     * 只要还「想播」而没出声，就继续给静音输出，直到额度用完。
                     *
                     * 三个前置条件都不能少：
                     * · `app_bg`：前台亮屏不会被挂起，空转纯浪费电；
                     * · `want_play`：用户按过暂停/停止就不算「在等歌」，别硬吊；
                     * · `pause_hold_until == 0`：用户按了暂停走另一条路，别抢。
                     *
                     * 注意**不要**要求 `has_sink`：拉流 403 / 取链全挂时 sink 根本没
                     * 落地，恰恰是最需要保活的场景（2026-12-04 的 397 秒静默）。
                     * 「有没有 sink」不是「用户要不要听」的判据。
                     */
                    if !sh.playing.load(Ordering::SeqCst)
                        && sh.app_bg.load(Ordering::SeqCst)
                        && sh.want_play.load(Ordering::SeqCst)
                        && sh.pause_hold_until.load(Ordering::SeqCst) == 0
                        && sh.hold_until.load(Ordering::SeqCst) == 0
                        && !sh.hold_spent.load(Ordering::SeqCst)
                    {
                        sh.hold_until.store(now_ms() + HOLD_MS, Ordering::SeqCst);
                        if !sh.stream_running.load(Ordering::SeqCst) {
                            match stream.play_stream() {
                                Ok(()) => {
                                    sh.stream_running.store(true, Ordering::SeqCst);
                                }
                                Err(e) => {
                                    log_line(&format!("hold: 重新拉起输出流失败: {e}"));
                                }
                            }
                        }
                        log_line(&format!(
                            "hold: 想播但没声 -> 静默保活 {}s idx={}",
                            HOLD_MS / 1000,
                            sh.index.load(Ordering::SeqCst)
                        ));
                    }
                    /*
                     * 暂停态补推到点（见 PAUSE_HOLD_MS）：收手。
                     *
                     * 只处理「用户按了暂停、到点前没恢复」这一种：中途 resume
                     * 会把 `playing` 翻回 true，这里就不再管；用户重新按暂停
                     * 会刷新截止时刻。输出本来就是停的，这里只清记号、确保
                     * AudioUnit 没被别的路径重新拉起来。
                     */
                    let mut pu = sh.pause_hold_until.load(Ordering::SeqCst);
                    if pu > 0 && now_ms() >= pu && !sh.playing.load(Ordering::SeqCst) {
                        sh.pause_hold_until.store(0, Ordering::SeqCst);
                        pu = 0;
                        let _ = stream.pause_stream();
                        sh.stream_running.store(false, Ordering::SeqCst);
                        log_line(&format!(
                            "pause: 暂停态补推 {} 分钟到点 -> 收手（输出保持停止）",
                            PAUSE_HOLD_MS / 60_000
                        ));
                    }
                    /*
                     * 回到前台就收掉暂停态补推，并当场重推一次。
                     *
                     * 后台被挂起期间系统可能把卡片推断成在播；人回到 App 时
                     * 先按引擎真值写一遍，后面的对表线程再慢慢维护。
                     * 停在暂停态、App 在前台 → 停输出、清记号、重推 ▶。
                     */
                    if pu > 0
                        && !sh.app_bg.load(Ordering::SeqCst)
                        && !sh.playing.load(Ordering::SeqCst)
                    {
                        sh.pause_hold_until.store(0, Ordering::SeqCst);
                        if let Err(e) = stream.pause_stream() {
                            log_line(&format!("pause: 回前台停输出 FAILED: {e}"));
                        }
                        sh.stream_running.store(false, Ordering::SeqCst);
                        /*
                         * 回到前台当场按真值重推一次。
                         *
                         * 后台被挂起期间系统可能把卡片推断成「在播」；亮屏 /
                         * 回 App 这一下要立刻纠正，不能等下一次 5 秒心跳
                         * （那时 App 可能又被冻住）。
                         */
                        let dur = *sh.duration.lock().unwrap_or_else(|e| e.into_inner());
                        crate::smtc::refresh_state(false, current_position(&sh), dur);
                        log_line("pause: 回到前台 -> 停输出并重推暂停态");
                    }
                }
                match rx.recv_timeout(Duration::from_millis(200)) {
                    Ok(Cmd::Play { src, index, duration_hint, start_at, autoplay, epoch, continuation }) => {
                        if continuation.is_some_and(|t| !sh.can_recover(t) || !sh.want_play.load(Ordering::SeqCst)) {
                            continue;
                        }
                        /*
                         * 被后来的点击顶掉了：这一条只剩「再建一次 HTTP 流」的代价，
                         * 建完立刻又会被换掉，中间那几秒还没有声音。
                         *
                         * 判据要严：只有**带代号**（epoch > 0）且**比最新代号小**才作废。
                         * epoch = 0 是内部路径（原生自己接下一首、恢复进度）发出来的，
                         * 没有代号可比，一律照旧执行。
                         */
                        if epoch > 0 {
                            let latest = sh.latest_epoch.load(Ordering::SeqCst);
                            let reset_at = sh.epoch_reset_at.load(Ordering::SeqCst);
                            let just_reset = reset_at > 0
                                && now_ms().saturating_sub(reset_at) < EPOCH_RESET_GRACE_MS;
                            if epoch < latest && !just_reset {
                                log_line(&format!(
                                    "play skipped idx={index} ep={epoch} < latest={latest}"
                                ));
                                continue;
                            }
                            if just_reset {
                                log_line(&format!(
                                    "play ep={epoch} 接受（前端刚重载，latest={latest} 不算数）"
                                ));
                            }
                        }
                        /*
                         * 新的 Play 已经落地（用户点播 / 原生 relay 接上 / 内部自救）：
                         * 前端交来的待播目标已经兑现，清掉——之后任何后台检查都不能
                         * 再按同一个旧目标重复接管。
                         */
                        clear_pending_fields(&sh);
                        // 这一代作废所有在飞的「后台取链」结果（见 relay_next 的 gen 校验）
                        sh.load_gen.fetch_add(1, Ordering::SeqCst);
                        /* 新的 Play 已经开始：换歌挂起结束，之后 Resume 不再被挡 */
                        sh.relay_target.store(usize::MAX, Ordering::SeqCst);
                        /* 新的加载：上一次「用户按暂停」的记号不再代表当前意图 */
                        *sh.pause_at.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        /* 已经接上新的声音：后台等源自愈到此结束 */
                        sh.relay_waiting.store(false, Ordering::SeqCst);
                        let path = src.as_str().to_string();
                        /* 记下这一首的源：短曲终（流被掐断）时要拿它从断点重开 */
                        *sh.cur_src.lock().unwrap_or_else(|e| e.into_inner()) = Some(src.clone());
                        /* 新的一首已经接上：曲终的静默保活到此结束 */
                        #[cfg(target_os = "ios")]
                        sh.hold_until.store(0, Ordering::SeqCst);
                        /*
                         * **`want_play` 跟 `autoplay` 走，不能一律置 true。**
                         *
                         * `autoplay=false` 只有两种来路：启动恢复上一次的暂停态
                         * （`restore noAuto`），或者取链途中用户按过暂停。两种都是
                         * 「用户要的是别出声」。以前这里无条件置 true，后台那套
                         * 「状态式静默保活」就会把 AudioUnit 又拉起来渲染静音——
                         * 卡片明明推的是暂停（rate=0），iOS 却因为进程真的在出声，
                         * 把灵动岛/锁屏画成播放态（2026-12-06 实报：强杀重开再回
                         * 桌面，岛显示在播、实际没声音）。保活只该服务「用户要听、
                         * 但链还没到」。
                         */
                        sh.want_play.store(autoplay, Ordering::SeqCst);
                        sh.hold_spent.store(false, Ordering::SeqCst);
                        /* 新的一首要出声：暂停保活也到此结束 */
                        sh.pause_hold_until.store(0, Ordering::SeqCst);
                        let remote = src.is_remote();
                        sh.seeking.store(false, Ordering::SeqCst);
                        watch = OutputWatch::default();
                        sh.sleep_stopped.store(false, Ordering::SeqCst);
                        if let Some(s) = sink.take() {
                            s.stop();
                        }
                        /*
                         * iOS：若这段时间被别的 App / 来电打断过（AudioUnit 已被
                         * 系统停用），新 sink 连到旧 mixer 照样没声。打断发生在
                         * 「加载中」时 resume 那条路没机会消费标记，只能在这里兜底：
                         * 连同 stream 一起重建，再往下用新 mixer 加载。
                         */
                        if sh.audio_interrupted.swap(false, Ordering::SeqCst) {
                            crate::smtc::ensure_session();
                            /*
                             * 顺手也打上「正在重建」：新建 AudioUnit 同样会让
                             * iOS 回一条「会话被打断」，不挡住的话这次换歌
                             * 会被自己那条中断停掉（见 `Player::rebuilding_now`）。
                             */
                            sh.rebuild_at.store(now_ms(), Ordering::SeqCst);
                            sh.rebuilding.store(true, Ordering::SeqCst);
                            let _rebuild_guard = RebuildGuard(&sh.rebuilding);
                            match OutputStreamBuilder::open_default_stream() {
                                Ok(ns) => {
                                    stream = ns;
                                    stream.log_on_drop(false);
                                    mixer = stream.mixer().clone();
                                    log_line("play: rebuilt dead stream after interruption");
                                }
                                Err(_) => {
                                    // 新流都开不出来：放回标记，下次再试
                                    sh.audio_interrupted.store(true, Ordering::SeqCst);
                                }
                            }
                        }
                        sh.playing.store(false, Ordering::SeqCst);
                        sh.ended.store(false, Ordering::SeqCst);
                        sh.spectrum.clear();
                        /*
                         * **换歌立刻把进度归零。**
                         *
                         * 加载窗口里「正在播放」卡还会被推几次（iOS 的
                         * `push_card_truth` 直接用 `state_lite()` 的真值重推），
                         * 不清的话卡上就是「新歌名 + 上一首的 2:34/3:24」——
                         * 2026-12-03 用户原话：「进度条的进度没变，歌名切换到下一首了」。
                         * 时长先用新歌的元数据，进度条至少知道这首多长。
                         */
                        *sh.started_at.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        *sh.position_base.lock().unwrap_or_else(|e| e.into_inner()) = 0.0;
                        *sh.played.lock().unwrap_or_else(|e| e.into_inner()) =
                            (0.0, Instant::now());
                        *sh.duration.lock().unwrap_or_else(|e| e.into_inner()) =
                            duration_hint.max(0.0);
                        // 缓冲进度归零：在线曲目由 load_remote 重新填
                        sh.buf_total.store(0, Ordering::SeqCst);
                        sh.buf_fetched.lock().unwrap_or_else(|e| e.into_inner()).store(0, Ordering::SeqCst);
                        // 畸形/不支持的文件可能让解码器 panic：隔离，避免拖垮音频线程与进程
                        let loaded = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            match &src {
                                TrackSrc::File(p) => load(&mixer, p, &sh, duration_hint),
                                TrackSrc::Url(u) => load_remote(&mixer, u, &sh, duration_hint),
                            }
                        }));
                        let failed: Option<String> = match loaded {
                            Ok(Ok(s)) => {
                                sh.index.store(index, Ordering::SeqCst);
                                /* 记下这首的地址：锁屏「上一曲」要立刻切回来，别再等取链 */
                                remember_src(&sh, index, src.clone());
                                /* 声音已经换到这首：挂起的 relay 目标 / 失败游标 / 重试轮数都作废 */
                                sh.relay_target.store(usize::MAX, Ordering::SeqCst);
                                sh.relay_cursor.store(usize::MAX, Ordering::SeqCst);
                                sh.relay_rounds.store(0, Ordering::SeqCst);
                                /* 新流能打开：上一轮的网络失败证据作废 */
                                crate::srchost::clear_stream_net_fail();
                                sh.remote.store(remote, Ordering::SeqCst);
                                *sh.track.lock().unwrap_or_else(|e| e.into_inner()) = Some(path.clone());

                                // 恢复上次进度：先 seek 再决定播/停。
                                // seek 失败（容器不支持随机定位）就老实从头开始，
                                // 避免界面显示 2:31 实际从 0:00 出声。
                                let dur = *sh.duration.lock().unwrap_or_else(|e| e.into_inner());
                                let mut start = start_at.max(0.0);
                                if dur > 0.0 {
                                    start = start.min((dur - 1.0).max(0.0));
                                }
                                // 先按住再 seek。
                                //
                                // 预取线程在 attach 的时候就已经把「第 0 秒」的前几块解出来了，
                                // sink 默认是播着的——不按一下，恢复进度时会先响一下开头再跳到目标位置。
                                // 暂停 → seek → 再按需播放，这一段就听不出来了。
                                s.pause();
                                /*
                                 * iOS：**seek 之前必须让 AudioUnit 跑着**。
                                 *
                                 * `sink.try_seek` 是阻塞等音频回调的（见 `Cmd::Seek`
                                 * 那段说明）。上一轮暂停把流停了，这里在「暂停着点歌 /
                                 * 换歌要续上进度」时就会卡死整条音频线程——症状跟锁屏
                                 * 拖进度条那次一模一样（2026-11-29）。
                                 * 起流是幂等的；真的不播的时候下面 else 分支会再停回去。
                                 */
                                #[cfg(target_os = "ios")]
                                {
                                    match stream.play_stream() {
                                        Ok(()) => {
                                            sh.stream_running.store(true, Ordering::SeqCst)
                                        }
                                        Err(e) => {
                                            log_line(&format!("play: start audio unit FAILED: {e}"))
                                        }
                                    }
                                }
                                if start > 0.5 {
                                    if s.try_seek(Duration::from_secs_f64(start)).is_err() {
                                        start = 0.0;
                                        let _ = s.try_seek(Duration::ZERO);
                                    }
                                }
                                *sh.position_base.lock().unwrap_or_else(|e| e.into_inner()) = start;
                                /* 换歌：把「声卡位置」也归到起点，否则新歌开头会先报上一首的位置 */
                                *sh.played.lock().unwrap_or_else(|e| e.into_inner()) = (start, Instant::now());
                                let still_wanted = continuation.map_or(true, |t|
                                    t.id == sh.recovery_id.load(Ordering::SeqCst)
                                        && sh.want_play.load(Ordering::SeqCst));
                                if autoplay && still_wanted {
                                    /* iOS：上一轮暂停把 AudioUnit 停了，起播先拉回来（幂等） */
                                    #[cfg(target_os = "ios")]
                                    {
                                        match stream.play_stream() {
                                            Ok(()) => {
                                                sh.stream_running.store(true, Ordering::SeqCst)
                                            }
                                            Err(e) => {
                                                log_line(&format!("play: start audio unit FAILED: {e}"))
                                            }
                                        }
                                    }
                                    s.play();
                                    *sh.started_at.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
                                    sh.playing.store(true, Ordering::SeqCst);
                                    /* 出声了：连续失败计数清零（断网那段过去了） */
                                    sh.dead_streak.store(0, Ordering::SeqCst);
                                    /* 出声了：「断网等待」结束（快照里那个标清掉，
                                     * 回前台自动续播的资格只属于真正在等网的时刻） */
                                    crate::resume::mark_net_wait(false);
                                    crate::resume::mark_stalled(false);
                                    /*
                                     * 真的出声了才记历史：加载失败的那一首不该出现在
                                     * 「最近播放」里（和前端那条口径一致）。
                                     */
                                    note_history(&sh, index);
                                } else {
                                    *sh.started_at.lock().unwrap_or_else(|e| e.into_inner()) = None;
                                    sh.playing.store(false, Ordering::SeqCst);
                                    sh.spectrum.clear();
                                    /*
                                     * iOS：「启动恢复队列不自动播」这条路 load 完是
                                     * 停着的——但 cpal 流在跑静音，系统照样认为
                                     * App 在出声（灵动岛按钮停在 ⏸ 的另一处来源，
                                     * 2026-11-29「刚打开应用岛显示播放态」）。
                                     * 停掉硬件，保持与卡片 playing=false 一致。
                                     */
                                    #[cfg(target_os = "ios")]
                                    {
                                        let _ = stream.pause_stream();
                                        sh.stream_running.store(false, Ordering::SeqCst);
                                    }
                                }
                                sink = Some(s);
                                sh.has_sink.store(true, Ordering::SeqCst);
                                None
                            }
                            Ok(Err(e)) => Some(e),
                            Err(_) => Some("解码该文件时发生异常，文件可能已损坏".to_string()),
                        };
                        let ok = failed.is_none();
                        if let Some(msg) = failed {
                            eprintln!("播放失败 {path}: {msg}");
                            /* 日志里留一行：iOS 的 stderr 拿不到，只有写到日志文件才查得动 */
                            log_line(&format!("play 失败 idx={index} remote={remote}: {msg}"));
                            /*
                             * 「这一首是原生自动接的」——曲终自己接的下一首，或者后台
                             * 取链接上的下一首。这两种情况后台没人接手，一旦加载失败就是
                             * **彻底静音**，用户听到的是「放到某首歌突然没声了，再也不往下走」。
                             */
                            let auto_chain = sh.auto.load(Ordering::SeqCst) >= 0
                                || sh.relayed.load(Ordering::SeqCst) >= 0;
                            *sh.track.lock().unwrap_or_else(|e| e.into_inner()) = None;
                            sh.remote.store(false, Ordering::SeqCst);
                            /*
                             * 加载失败时保留请求的续播点：前端 `salvage` 会按错误帧里的
                             * position 重试。以前这里停在开头 0，用户在 89 秒断流后重连
                             * 会被直接甩回 0 秒从头放。
                             */
                            if start_at > 0.5 {
                                let keep = if duration_hint > 0.0 {
                                    start_at.min(duration_hint)
                                } else {
                                    start_at
                                };
                                *sh.position_base.lock().unwrap_or_else(|e| e.into_inner()) = keep;
                                *sh.played.lock().unwrap_or_else(|e| e.into_inner()) =
                                    (keep, Instant::now());
                            }
                            /*
                             * 自动链接失败：**下标留着**，交给下面的 relay 从这首往后接。
                             * 用户自己点的那首失败才清成 MAX——前端会弹提示并自己重试，
                             * 原生抢跑跳首反而会让两边的下标打架。
                             */
                            sh.index.store(if auto_chain { index } else { usize::MAX }, Ordering::SeqCst);
                            // 通知前端：本地文件提示后自动跳下一首；在线曲目只提示、不跳（见 PlayerProvider）
                            let text = if remote {
                                // 这里**不能**说「暂无版权」：取链已经成功了，挂的是拉流/解码，
                                // 两者是完全不同的问题，提示混在一起会让用户跑去反复换源
                                format!("在线曲目加载失败：{msg}")
                            } else {
                                format!("无法播放「{}」：{msg}", short_name(&path))
                            };
                            *sh.error.lock().unwrap_or_else(|e| e.into_inner()) = Some(text);
                            /*
                             * 自动链上坏了就跳过这首继续（`relay_next` 从当前下标往后接）。
                             * 接上了就把提示清掉——否则用户回来看见一条「加载失败」的红条，
                             * 而歌其实一直好好放着。
                             */
                            /*
                             * 自动链上坏了：分两种走法。
                             *
                             * **试听片段**（平台把「请到客户端收听」的提示音当直链给）：
                             * 这不是「这一首不存在」，换个源就有整曲——用户手动重选同一首
                             * 就能放（2026-12-03 实测）。所以先给前端一个换源窗口：
                             * 前端 `salvage` 会绕过缓存重取链（它能跨平台搜索，原生不能），
                             * 成功了这首就接着放，用户根本听不到「跳了一首」。
                             * 窗口期内前端只要动过（`load_gen` 变 / 重新出声），这里就不插手。
                             *
                             * 其它加载失败（404 / 解码不了）换源也白搭，直接往后接。
                             */
                            let trial_reject = remote && msg.contains("试听片段");
                            /*
                             * **地址过期（403/401/410）≠ 这首歌没有。**
                             *
                             * 平台回的是带签名的临时直链，放久了或者被别处用过
                             * 就回 403——同一首歌问第二次往往就是另一个 CDN 的
                             * 地址、照样能放。以前这里一律「往下接一首」，用户
                             * 听到的就是「连着跳过好几首，那几首一次都没响过」
                             * （2026-12-09 日志 idx=26~30 一秒内连跳五首，全是 403）。
                             *
                             * 同曲重取放线程里做（取链 1~9 秒，不能挡音频线程）；
                             * 重取失败或探活不过，它会自己 `relay_next` 往下接，
                             * 不会停在这儿。
                             */
                            let expired = auto_chain && remote && url_expired(&msg);
                            /*
                             * 连着几首都放不出来 → 按断网处理，停在这儿等网。
                             *
                             * 见 `Shared::dead_streak`：断网时每一首都「取链失败」
                             * 或「拉流失败」，继续往后接就是把整张歌单吃空。
                             * 停在当前这一首、挂一个自愈重试，网回来接着放同一首。
                             */
                            let streak = if auto_chain {
                                sh.dead_streak.fetch_add(1, Ordering::SeqCst) + 1
                            } else {
                                /* 用户自己点的那首失败：前端会提示并重试，不参与计数 */
                                0
                            };
                            /*
                             * 和 `judge_net_storm` 同一把尺子：网活着时的超时
                             * 不算断网——否则连续三首拉流超时（某个 CDN/域名
                             * 慢）会把整条队列钉在原地等「网」，其实换一首/换源
                             * 就能放。
                             */
                            let network_msg = crate::srchost::net_like(&msg);
                            let stream_bad = crate::srchost::stream_net_fail_recent(90_000);
                            if auto_chain && remote && network_msg {
                                crate::srchost::mark_stream_net_fail();
                            }
                            /*
                             * 除了原来的「连 3 首 + 网断」判据，再加一条**播放流自身的
                             * 网络失败证据**：刚断流/重开同一首时连接超时，说明不是
                             * 一首歌的 CDN 慢而是网络正在掉——哪怕某个接口刚回过 4xx
                             * 让 `net_alive_recent` 为真，也不能继续跳歌（2026-12-21
                             * 17:43 后台一口气跳过 97/98/99 三首就是这么发生的）。
                             */
                            let net_storm = auto_chain && (
                                (streak >= NET_STREAK_MAX
                                    && network_msg
                                    && !crate::srchost::net_alive_recent(30_000))
                                || (streak >= 1
                                    && remote
                                    && network_msg
                                    && stream_bad)
                            );
                            if net_storm {
                                log_line(&format!(
                                    "play 失败 idx={index} 连续 {streak} 首没出声：停在原地等网"
                                ));
                                sh.ended.store(true, Ordering::SeqCst);
                                crate::resume::mark_net_wait(true);
                                crate::resume::mark_stalled(false);
                                relay_retry_later(sh.clone(), tx_self.clone(), sh.load_gen.load(Ordering::SeqCst));
                            } else if expired
                                && allow_rebind(&sh, index)
                                && rebind_same_track(&sh, &tx_self, index, Some(&path), None)
                            {
                                log_line(&format!(
                                    "play 失败 idx={index} 地址过期 -> 同曲换源重取"
                                ));
                            } else if auto_chain && trial_reject {
                                let sh3 = sh.clone();
                                let tx3 = tx_self.clone();
                                let gen = sh.load_gen.load(Ordering::SeqCst);
                                std::thread::spawn(move || {
                                    /*
                                     * 先等 5 秒。**这段时间前端还在轮询 `player_state`**
                                     * 就说明 JS 活着、正在换源（`salvage` 一轮 1~3 秒，
                                     * 慢的时候到 11 秒），再多给 8 秒；
                                     * JS 被冻住（iOS 后台 / 桌面窗口收起）时没人换得了源，
                                     * 5 秒一到就自己接下一首——静音 5 秒已经够长了。
                                     */
                                    let js_alive = |sh: &Shared| {
                                        sh.js_at
                                            .lock()
                                            .ok()
                                            .and_then(|t| *t)
                                            .map(|t| t.elapsed() < Duration::from_millis(5_000))
                                            .unwrap_or(false)
                                    };
                                    std::thread::sleep(Duration::from_millis(5_000));
                                    if js_alive(&sh3) {
                                        std::thread::sleep(Duration::from_millis(8_000));
                                    }
                                    /* 有人接手了（换源成功 / 前端自己跳了）：不插手 */
                                    if sh3.load_gen.load(Ordering::SeqCst) != gen {
                                        return;
                                    }
                                    if sh3.playing.load(Ordering::SeqCst) {
                                        return;
                                    }
                                    /*
                                     * 这段等待里用户按过暂停：他刚说了「别放」，
                                     * 到点自己接下一首是最让人恼火的越权。
                                     */
                                    let user_stopped = sh3
                                        .pause_at
                                        .lock()
                                        .ok()
                                        .and_then(|t| *t)
                                        .map(|t| t.elapsed() < Duration::from_millis(14_000))
                                        .unwrap_or(false);
                                    if user_stopped {
                                        return;
                                    }
                                    log_line(&format!(
                                        "播放失败 idx={index} 试听片段：换源没救回来 → 原生接下一首"
                                    ));
                                    if relay_next(&sh3, &tx3) {
                                        *sh3.error.lock().unwrap_or_else(|e| e.into_inner()) = None;
                                    }
                                });
                            } else if auto_chain && relay_next(&sh, &tx_self) {
                                *sh.error.lock().unwrap_or_else(|e| e.into_inner()) = None;
                            }
                            /*
                             * 这一支在前面为了 `try_seek` 已经把 AudioUnit 拉起来了；
                             * 加载失败时 sink 没落地，不停回去就等于「没歌却在出声」，
                             * 系统卡又停在 ⏸（和冷启动同一类问题）。
                             *
                             * **但后台失败不能停**（2026-12-04 16:00 的 397 秒静默）：
                             * 停了就没有音频输出，iOS 半分钟内把进程挂起，relay 取链、
                             * 前端换源、看门狗**全部冻住**直到用户亮屏。用户明明还在
                             * 等着听下一首，界面上却一直转圈。
                             * 后台留着静音输出（听不见），把「接下一首」的时间窗保住；
                             * 前台才真停——人就在看着屏幕，不会挂起，也省电。
                             */
                            #[cfg(target_os = "ios")]
                            if !sh.app_bg.load(Ordering::SeqCst) {
                                let _ = stream.pause_stream();
                                sh.stream_running.store(false, Ordering::SeqCst);
                            }
                        }
                        /*
                         * 起唱之后顺手把**下一首**的直链先取好。
                         *
                         * 后台 JS 被冻住时没人补表，曲终现场取链会有 1~3 秒空白；
                         * 这首有几分钟，足够原生慢慢取。表里已经有货（前台 JS 补过）
                         * 就什么都不做，不跟它抢配额。
                         */
                        if ok {
                            spawn_ahead(&sh, &tx_self);
                        }
                    }
                    Ok(Cmd::HaltForSwitch { duration_hint }) => {
                        /*
                         * 只停这一首的 sink，不碰 `pause_at` / `want_play`：
                         * 用户没有按暂停，只是在等下一首的链。取到链后
                         * `Cmd::Play` 会直接把新 sink 接上。
                         *
                         * AudioUnit 也**不关**：后台取链最长要 9 秒 + 探活 4 秒，
                         * 关掉输出 iOS 可能把进程挂起，relay 线程跟着冻死；留着
                         * 空转静音既省事又把「接歌窗口」撑住。
                         */
                        if let Some(s) = sink.as_ref() {
                            s.pause();
                        }
                        sh.playing.store(false, Ordering::SeqCst);
                        sh.spectrum.clear();
                        *sh.started_at.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        *sh.position_base.lock().unwrap_or_else(|e| e.into_inner()) = 0.0;
                        *sh.played.lock().unwrap_or_else(|e| e.into_inner()) =
                            (0.0, Instant::now());
                        /* 卡上先按目标曲的时长摆，进度条从 0 开始等这首真正接上 */
                        *sh.duration.lock().unwrap_or_else(|e| e.into_inner()) =
                            duration_hint.max(0.0);
                        /* 上一首的缓冲进度不该画到新歌名下；换一只新计数器，
                           旧 reader 还在写它自己那份 Arc，不会再冒到新卡上 */
                        sh.buf_total.store(0, Ordering::SeqCst);
                        if let Ok(mut g) = sh.buf_fetched.lock() {
                            *g = Arc::new(AtomicU64::new(0));
                        }
                        log_line(&format!(
                            "halt: 换歌取链，先停上一首 idx={}",
                            sh.index.load(Ordering::SeqCst)
                        ));
                    }
                    Ok(Cmd::Pause { hold }) => {
                        watch.suspend();
                        /*
                         * 只有用户主动按的暂停（`hold=true`）才写 `pause_at` / 清
                         * `relay_waiting`；`hold=false` 是「让路」（来电 / 别的 App
                         * 抢会话 / 定时关闭改成 hold=true），只停输出，不替用户说
                         * 「别放了」。2026-12-21 日志里让路暂停把 `pause_at` 写上，
                         * 后台自愈线程醒来看到它直接退出，之后 42 分钟静音。
                         */
                        apply_pause_intent(&sh, hold);
                        if let Some(s) = sink.as_ref() {
                            s.pause();
                        }
                        let pos = sh.played.lock().unwrap_or_else(|e| e.into_inner()).0;
                        *sh.position_base.lock().unwrap_or_else(|e| e.into_inner()) = pos;
                        *sh.played.lock().unwrap_or_else(|e| e.into_inner()) = (pos, Instant::now());
                        *sh.started_at.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        sh.playing.store(false, Ordering::SeqCst);
                        sh.spectrum.clear();
                        /*
                         * iOS 输出流（AudioUnit）的处理：
                         *
                         * · 前台 / 后台 + 用户暂停 → **都真停**。系统「正在播放」
                         *   卡的键看的是真实音频输出：只要 AudioUnit 还在渲染，
                         *   哪怕全是静音，系统也把卡片画成 ⏸「正在播放」
                         *   （2026-12-05 用户报：暂停后去桌面再打开灵动岛，键又
                         *   变回暂停键）。所以暂停一律停输出，只把
                         *   `AVAudioSession` 保持 active，让系统按「暂停的
                         *   Now Playing」保留卡片。
                         *
                         *   后台暂停另记 `pause_hold_until`：App 被挂起前那几秒
                         *   由对表线程补推暂停态；真挂起后由系统保留卡片，点播放
                         *   时系统会唤醒 App。
                         *
                         * · 不 hold（来电 / 别的 App 抢会话 / 定时关闭）：真停，把音频
                         *   会话和硬件让出去——这时继续占着会让对方没声。
                         */
                        #[cfg(target_os = "ios")]
                        {
                            let bg = sh.app_bg.load(Ordering::SeqCst);
                            /*
                             * 「有曲目挂着」的判据不能只看 `has_sink`。
                             *
                             * sink 是**这一首**的解码器：被别的 App 打断、或上一首
                             * 取链失败时根本没有 sink，可卡片上明明还有一首歌、用户
                             * 随时会点回来。这种情形也要记 `pause_hold_until`，让对表
                             * 线程在进程还活着时把暂停态补推上去。
                             */
                            let has_track = sh
                                .track
                                .lock()
                                .map(|t| t.as_ref().map(|s| !s.is_empty()).unwrap_or(false))
                                .unwrap_or(false);
                            if hold
                                && bg
                                && (sh.has_sink.load(Ordering::SeqCst) || has_track)
                            {
                                /*
                                 * **用户暂停：不要静音保活。**
                                 *
                                 * 旧版在后台暂停时故意让 AudioUnit 继续渲染
                                 * 静音，想把进程吊住、把锁屏卡留住。代价是系统
                                 * 「正在播放」卡按**真实音频输出**判断播放态：
                                 * 明明已经暂停，岛上/锁屏却画成 ⏸「正在播放」，
                                 * 用户点一下还会发来一条 pause（2026-12-05 实报）。
                                 *
                                 * 现在只停音频输出，`AVAudioSession` 保持 active：
                                 * 系统按「暂停的 Now Playing」保留卡片（暂停的媒体
                                 * 本来就会留在锁屏），播放键由 `MPRemoteCommandCenter`
                                 * 唤醒 App。这样卡上的键和真实状态一致。
                                 *
                                 * `pause_hold_until` 仍然记一笔：App 还没被系统挂起
                                 * 的那几秒里，250ms 对表线程会按几秒的节奏补推暂停态
                                 * （见 lib.rs），把「刚停输出」这一刻的推断纠回来。
                                 */
                                sh.pause_hold_until
                                    .store(now_ms() + PAUSE_HOLD_MS, Ordering::SeqCst);
                                /*
                                 * 无条件停：`pause_stream` 自己幂等（cpal 里
                                 * `if stream.playing` 才真停）。以前拿
                                 * `stream_running` 做闸门，但那个记号在
                                 * `Resume` / `RebuildStream` 里漏更新过——一旦
                                 * 它停在 false，这里就会**跳过停输出**，静音继续
                                 * 渲染，卡又被系统画成在播。
                                 */
                                match stream.pause_stream() {
                                    Ok(()) => {
                                        sh.stream_running.store(false, Ordering::SeqCst)
                                    }
                                    Err(e) => log_line(&format!(
                                        "pause: 后台暂停停输出 FAILED: {e}"
                                    )),
                                }
                                /* 会话别回收：暂停的 Now Playing 要靠它留在系统里。
                                 * 用安静版：此刻若别的 App 刚把我们打断、正在出声，
                                 * 补激活会把对方的声掐掉（2026-12-13「抖音被掐一次」） */
                                crate::smtc::ensure_session_if_quiet();
                                log_line(&format!(
                                    "pause: 后台暂停 -> 停输出（不做静音保活，卡片保持暂停）idx={}",
                                    sh.index.load(Ordering::SeqCst)
                                ));
                            } else {
                                sh.pause_hold_until.store(0, Ordering::SeqCst);
                                /* 留痕：下次排查「卡片怎么没了」，先看这行是「前台」还是「让路」 */
                                let why = if hold { "前台" } else { "让路" };
                                match stream.pause_stream() {
                                    Ok(()) => {
                                        sh.stream_running.store(false, Ordering::SeqCst);
                                        log_line(&format!(
                                            "pause: 真停输出（{why}）idx={}",
                                            sh.index.load(Ordering::SeqCst)
                                        ))
                                    }
                                    Err(e) => {
                                        log_line(&format!("pause: stop audio unit FAILED: {e}"))
                                    }
                                }
                            }
                            /*
                             * 输出刚停：立刻按真值重推一次卡。
                             *
                             * 系统是拿「真实音频输出」推断播放态的，停输出这一刻它
                             * 可能还停在上一帧（⏸）；等前端下一次 `smtc_update` 或
                             * 对表线程太慢——用户在这几百毫秒里拉开灵动岛，看到的
                             * 就是「明明暂停了却还是暂停键」。当场写一遍最稳。
                             */
                            let dur_now =
                                *sh.duration.lock().unwrap_or_else(|e| e.into_inner());
                            crate::smtc::refresh_state(false, pos, dur_now);
                        }
                        /* `hold` 与 `bg` 只在 iOS 分支用得上 */
                        #[cfg(not(target_os = "ios"))]
                        let _ = hold;
                    }
                    Ok(Cmd::RearmRelayHold) => {
                        /*
                         * iOS：中断结束 / 别的 App 让出音频后，relay 还在等自愈。
                         * 重新给静默保活续额度并把输出流拉起来，别让系统把进程挂起；
                         * 只续输出，不碰 sink（旧歌已停，Resume 会放错歌）。
                         */
                        #[cfg(target_os = "ios")]
                        {
                            let waiting = sh.relay_waiting.load(Ordering::SeqCst)
                                || sh.relay_inflight.load(Ordering::SeqCst) > 0
                                || sh.relay_target.load(Ordering::SeqCst) != usize::MAX
                                || (sh.pending_target.load(Ordering::SeqCst) != usize::MAX
                                    && sh.pending_want.load(Ordering::SeqCst));
                            if waiting && !sh.playing.load(Ordering::SeqCst) {
                                sh.want_play.store(true, Ordering::SeqCst);
                                sh.hold_spent.store(false, Ordering::SeqCst);
                                sh.pause_hold_until.store(0, Ordering::SeqCst);
                                sh.hold_until.store(now_ms() + HOLD_MS, Ordering::SeqCst);
                                crate::smtc::ensure_session_if_quiet();
                                if !sh.stream_running.load(Ordering::SeqCst) {
                                    match stream.play_stream() {
                                        Ok(()) => {
                                            sh.stream_running.store(true, Ordering::SeqCst);
                                        }
                                        Err(e) => {
                                            log_line(&format!("hold: 中断后重拉输出流失败: {e}"));
                                        }
                                    }
                                }
                                log_line(&format!(
                                    "hold: 中断结束 -> 恢复 relay 静默保活 idx={}",
                                    sh.index.load(Ordering::SeqCst)
                                ));
                            }
                        }
                    }
                    Ok(Cmd::HoldPause) => {
                        /*
                         * 进后台那一刻才发现「哦，刚才是暂停状态」。
                         *
                         * 典型路径：用户在前台按了暂停（我们真停了流），随手锁屏。
                         * 这里**不再拉静音保活**：静音渲染会被系统当成「正在播放」，
                         * 灵动岛于是画成 ⏸，和真实暂停状态相反（2026-12-05 实报）。
                         *
                         * 现在的做法是保持输出停止、`AVAudioSession` 保持 active。
                         * 暂停的 Now Playing 由系统保留在锁屏；App 真被挂起也没关系，
                         * 用户在锁屏/岛上按播放时系统会把进程唤醒并送来 play 命令。
                         *
                         * 条件要严：只有「用户暂停过（pause_at 有记号）＋ 有曲目
                         * 挂着 ＋ 没在播」才做。Stop 过（has_sink=false）、或正在
                         * 后台连放（playing=true）都不该碰。
                         */
                        #[cfg(target_os = "ios")]
                        {
                            /* 和 `Cmd::Pause` 一样：sink 没了但有曲目挂着，也算「暂停中」 */
                            let has_track = sh
                                .track
                                .lock()
                                .map(|t| t.as_ref().map(|s| !s.is_empty()).unwrap_or(false))
                                .unwrap_or(false);
                            let paused = !sh.playing.load(Ordering::SeqCst)
                                && (sh.has_sink.load(Ordering::SeqCst) || has_track)
                                && sh.pause_at
                                    .lock()
                                    .map(|g| g.is_some())
                                    .unwrap_or(false);
                            if paused && sh.pause_hold_until.load(Ordering::SeqCst) == 0 {
                                /* 后台待久了会话可能已被系统收回，先要回来——
                                 * 但别人在出声时别抢（同 2026-12-13「抖音被掐一次」） */
                                crate::smtc::ensure_session_if_quiet();
                                sh.pause_hold_until
                                    .store(now_ms() + PAUSE_HOLD_MS, Ordering::SeqCst);
                                /* 无条件停（幂等），理由同 `Cmd::Pause` 后台分支 */
                                match stream.pause_stream() {
                                    Ok(()) => {
                                        sh.stream_running.store(false, Ordering::SeqCst)
                                    }
                                    Err(e) => log_line(&format!(
                                        "pause: 切后台停输出 FAILED: {e}"
                                    )),
                                }
                                log_line(&format!(
                                    "pause: 切后台 -> 停输出（不做静音保活，卡片保持暂停）idx={}",
                                    sh.index.load(Ordering::SeqCst)
                                ));
                                /* 进后台这一刻也当场重推一次，别等 2 秒心跳 */
                                let dur_now =
                                    *sh.duration.lock().unwrap_or_else(|e| e.into_inner());
                                crate::smtc::refresh_state(
                                    false,
                                    current_position(&sh),
                                    dur_now,
                                );
                            }
                        }
                    }
                    Ok(Cmd::Resume) => {
                        watch = OutputWatch::default();
                        sh.sleep_stopped.store(false, Ordering::SeqCst);
                        /*
                         * **正在等下一首的链：别把上一首的 sink 放出来。**
                         *
                         * `HaltForSwitch` 把旧歌停住之后，卡上已经是新歌。这 1~9 秒里
                         * 用户要是点了播放（或蓝牙/系统送来一条 resume），旧 sink 还在
                         * `sink` 里——不挡的话，耳朵里会突然响起上一首（从 0 秒），
                         * 而卡上是新歌，又回到「信息与声音对不上」。
                         *
                         * `relay_target != MAX` 正好就是「换歌挂起中」：取到链的
                         * `Cmd::Play` 会把它清掉并自动起播，这里什么都不用做。
                         */
                        /*
                         * 先处理「前端点名、还在取链」的待播目标：用户按播放 / 系统
                         * 送来 resume 时，若 pending 还在，绝不能走下面放旧 sink
                         * 的路（那是上一首），也不能被原来那首的空 sink 拖着重载。
                         * 立即按 pending 目标接管；链还没就绪就保留 pending 并
                         * 继续等（后台由 tick 接力，前台由 JS 取链落地）。
                         */
                        let pt = sh.pending_target.load(Ordering::SeqCst);
                        if pt != usize::MAX {
                            sh.want_play.store(true, Ordering::SeqCst);
                            sh.pending_want.store(true, Ordering::SeqCst);
                            sh.hold_spent.store(false, Ordering::SeqCst);
                            sh.pause_hold_until.store(0, Ordering::SeqCst);
                            *sh.pause_at.lock().unwrap_or_else(|e| e.into_inner()) = None;
                            #[cfg(target_os = "ios")]
                            sh.hold_until.store(now_ms() + HOLD_MS, Ordering::SeqCst);
                            log_line(&format!("resume: 按待播目标 idx={pt} 接管"));
                            let _ = try_pending_relay(&sh, &tx_self, false);
                            /* 旧 sink 是上一首：无论接管成没成都不能放它 */
                            continue;
                        }
                        let pend = sh.relay_target.load(Ordering::SeqCst);
                        if pend != usize::MAX {
                            if sh.relay_inflight.load(Ordering::SeqCst) > 0 {
                                log_line("resume ignored: waiting for next track");
                                continue;
                            }
                            /*
                             * 挂着目标、但没有取链线程在飞 = 上一轮已经失败、
                             * 正在等 `relay_retry_later` 的 15/30 秒。用户按了
                             * 播放就是「我现在就要听」：立刻重试这一首，不能让
                             * Resume 被一个停着不动的目标长期吞掉（用户点播放
                             * 毫无反应，只能干等重试）。
                             */
                            log_line(&format!(
                                "resume: 等重试中的目标 idx={pend} 立即重试"
                            ));
                            /*
                             * 用户明确点了播放：暂停记号当场清掉（否则自愈线程
                             * 醒来看到 `pause_at` 有值就收手，重试一次后又停）。
                             */
                            *sh.pause_at.lock().unwrap_or_else(|e| e.into_inner()) = None;
                            sh.want_play.store(true, Ordering::SeqCst);
                            sh.pause_hold_until.store(0, Ordering::SeqCst);
                            sh.relay_target.store(pend, Ordering::SeqCst);
                            if relay_dir(&sh, &tx_self, 0, Dir::Next, true, true) {
                                continue;
                            }
                            /* 链里连这一首都没有：清掉目标退回普通 resume */
                            sh.relay_target.store(usize::MAX, Ordering::SeqCst);
                        }
                        *sh.pause_at.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        /* 用户要听了：状态式保活重新生效，额度也重新给满 */
                        sh.want_play.store(true, Ordering::SeqCst);
                        sh.hold_spent.store(false, Ordering::SeqCst);
                        /* 恢复出声：暂停保活结束（下面 play_stream 幂等，流若还活着不会重开） */
                        sh.pause_hold_until.store(0, Ordering::SeqCst);
                        /*
                         * iOS：先把 AudioUnit 拉起来再放 sink（顺序无硬要求，
                         * 但先有输出硬件、sink 再吐样本，起播那一帧不丢）。
                         * 已在跑时 cpal 内部幂等（`if !stream.playing`）。
                         */
                        #[cfg(target_os = "ios")]
                        {
                            match stream.play_stream() {
                                Ok(()) => {
                                    sh.stream_running.store(true, Ordering::SeqCst)
                                }
                                Err(e) => {
                                    log_line(&format!("resume: start audio unit FAILED: {e}"))
                                }
                            }
                        }
                        /*
                         * **sink 已经放空（短曲终/断流后停在断点，没被丢掉）：
                         * 别拿它直接 play。**
                         *
                         * 空 sink 一 `play()` 就会被曲终检测立刻再报一次 `end`
                         * （位置还在断点、离结尾差得远）；这是同一首的第三/四次
                         * 报空时，会被当成「连续断流 → 真曲终」自动切下一首
                         * —— 用户再点一次播放，歌又跳走了。
                         * 按断点重装一遍当前曲目（走内部 `Cmd::Play`，epoch=0），
                         * 网络还断着就正常报错停在原地，网络好了就从断点续上。
                         */
                        if let Some(s) = sink.as_ref() {
                            if s.empty() {
                                let (pos, _) =
                                    *sh.played.lock().unwrap_or_else(|e| e.into_inner());
                                let dur = *sh.duration.lock().unwrap_or_else(|e| e.into_inner());
                                let src = sh.cur_src.lock().ok().and_then(|g| g.clone());
                                if (dur <= 0.0 || pos + 3.0 < dur) && src.is_some() {
                                    log_line(&format!(
                                        "resume on empty sink -> reload at {pos:.1}/{dur:.1}"
                                    ));
                                    let _ = tx_self.send(Cmd::Play {
                                        src: src.unwrap(),
                                        index: sh.index.load(Ordering::SeqCst),
                                        duration_hint: dur,
                                        start_at: pos,
                                        autoplay: true,
                                        /* 内部自救：不带代号 */
                                        epoch: 0,
                                        continuation: Some(sh.recovery_ticket()),
                                    });
                                    continue;
                                }
                            }
                        }
                        if let Some(s) = sink.as_ref() {
                            s.play();
                            *sh.started_at.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
                            sh.playing.store(true, Ordering::SeqCst);
                            // 暂停会使旧预取任务失效，锁屏恢复后要重新检查队头有效期。
                            spawn_ahead(&sh, &tx_self);
                        } else {
                            /*
                             * 没有可放的 sink：不能把 AudioUnit 空转着。
                             * 空转渲染静音会被系统当成「正在播放」，卡又画成 ⏸
                             * （用户看到的正是「暂停着，岛却是暂停键」）。
                             */
                            #[cfg(target_os = "ios")]
                            {
                                let _ = stream.pause_stream();
                                sh.stream_running.store(false, Ordering::SeqCst);
                            }
                        }
                    }
                    Ok(Cmd::RebuildStream { mut ticket, start_at, cause }) => {
                        let stalled = cause == RebuildCause::Stall;
                        let automatic = cause != RebuildCause::Manual;
                        if !sh.can_recover(ticket)
                            || (automatic && crate::smtc::other_audio_playing())
                            || (stalled && (!sh.want_play.load(Ordering::SeqCst)
                                || sh.seeking.load(Ordering::SeqCst)
                                || sh.audio_interrupted.load(Ordering::SeqCst)))
                        {
                            continue;
                        }
                        /* 新流是「活的」：暂停保活到此结束（旧流反正已经扔了） */
                        sh.pause_hold_until.store(0, Ordering::SeqCst);
                        /*
                         * 先打「正在重建」的记号：重配音频会话会引出一条
                         * 「会话被打断」，中断观察要先看见这枚记号才会忽略它
                         * （见 `Player::rebuilding_now` 与 smtc 的 Began 分支）。
                         * `_rebuild_guard` 离开作用域自动清掉，`continue` 也覆盖。
                         */
                        sh.rebuild_at.store(now_ms(), Ordering::SeqCst);
                        sh.rebuilding.store(true, Ordering::SeqCst);
                        let _rebuild_guard = RebuildGuard(&sh.rebuilding);
                        /*
                         * iOS 音频被别的 App / 来电打断后：系统把我们的 AudioUnit
                         * 停了，cpal 不会自己重启，rodio 的 `sink.play()` 又只改
                         * 静音标志——普通 resume 落在死流上，界面"在播"却没声。
                         * 唯一恢复手段就是把整个输出流重建一遍（= 重启应用做的
                         * 那件事），再把当前这首从打断时的进度续上。
                         *
                         * 顺序要紧：先把会话激活（AudioUnit 创建需要 active 的
                         * session），再开新 stream、换 mixer，最后重新加载曲目。
                         */
                        if sh.load_gen.compare_exchange(ticket.load, ticket.load + 1,
                            Ordering::SeqCst, Ordering::SeqCst).is_err() {
                            continue;
                        }
                        ticket.load += 1;
                        *sh.position_base.lock().unwrap_or_else(|e| e.into_inner()) = start_at;
                        sh.media_moving.store(false, Ordering::Relaxed);
                        if let Some(s) = sink.take() {
                            s.stop();
                        }
                        sh.playing.store(false, Ordering::SeqCst);
                        sh.has_sink.store(false, Ordering::SeqCst);
                        sh.spectrum.clear();
                        if stalled { watch.suspend(); } else { watch = OutputWatch::default(); }
                        /* 会话可能仍是 deactivate 状态，先要回来（强行要，不看缓存判断） */
                        crate::smtc::ensure_session_hard();
                        let rebuilt = OutputStreamBuilder::open_default_stream();
                        match rebuilt {
                            Ok(ns) => {
                                stream = ns;
                                stream.log_on_drop(false);
                                /* 新流开出来就是跑的（cpal 构造里 start） */
                                sh.stream_running.store(true, Ordering::SeqCst);
                                mixer = stream.mixer().clone();
                                /* 当前曲目：在线走 Url、本地走 File；没有就不硬造 */
                                let cur = sh
                                    .track
                                    .lock()
                                    .ok()
                                    .and_then(|t| t.clone())
                                    .filter(|p| !p.is_empty());
                                let remote = sh.remote.load(Ordering::SeqCst);
                                let dur = *sh.duration.lock().unwrap_or_else(|e| e.into_inner());
                                let loaded = match cur {
                                    Some(path) => {
                                        let src = if remote {
                                            TrackSrc::Url(path)
                                        } else {
                                            TrackSrc::File(path)
                                        };
                                        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                                            match &src {
                                                TrackSrc::File(p) => load(&mixer, p, &sh, dur),
                                                TrackSrc::Url(u) => load_remote(&mixer, u, &sh, dur),
                                            }
                                        }))
                                    }
                                    // 打断时还没加载任何曲目：流重建好即可，不 load
                                    None => {
                                        sh.audio_interrupted.store(false, Ordering::SeqCst);
                                        /* 新流是开出来就跑的；没有曲目就别让 AudioUnit 空转 */
                                        #[cfg(target_os = "ios")]
                                        {
                                            let _ = stream.pause_stream();
                                            sh.stream_running.store(false, Ordering::SeqCst);
                                        }
                                        log_line("rebuild stream: no current track, done");
                                        continue;
                                    }
                                };
                                match loaded {
                                    Ok(Ok(s)) => {
                                        s.pause();
                                        let mut at = start_at.max(0.0);
                                        if dur > 0.0 {
                                            at = at.min((dur - 1.0).max(0.0));
                                        }
                                        /* iOS：seek 要音频回调在跑才回得来（见 `Cmd::Seek`） */
                                        #[cfg(target_os = "ios")]
                                        {
                                            let _ = stream.play_stream();
                                        }
                                        if at > 0.5 && s.try_seek(Duration::from_secs_f64(at)).is_err() {
                                            at = 0.0;
                                            let _ = s.try_seek(Duration::ZERO);
                                        }
                                        *sh.position_base.lock().unwrap_or_else(|e| e.into_inner()) = at;
                                        *sh.played.lock().unwrap_or_else(|e| e.into_inner()) =
                                            (at, Instant::now());
                                        // 重建和网络加载期间也可能收到暂停、换歌或新的中断。
                                        let resume = sh.can_recover(ticket)
                                            && !(automatic && crate::smtc::other_audio_playing());
                                        if resume {
                                            sh.want_play.store(true, Ordering::SeqCst);
                                            *sh.pause_at.lock().unwrap_or_else(|e| e.into_inner()) = None;
                                            /* iOS：新流是开出来的（在跑），对齐旧状态；
                                               resume=false 的对应分支停在下面 */
                                            #[cfg(target_os = "ios")]
                                            let _ = stream.play_stream();
                                            s.play();
                                            *sh.started_at.lock().unwrap_or_else(|e| e.into_inner()) =
                                                Some(Instant::now());
                                            sh.playing.store(true, Ordering::SeqCst);
                                        } else {
                                            *sh.started_at.lock().unwrap_or_else(|e| e.into_inner()) = None;
                                            sh.playing.store(false, Ordering::SeqCst);
                                            /* iOS：恢复到「停着」就把硬件也停住（同 Cmd::Pause） */
                                            #[cfg(target_os = "ios")]
                                            {
                                                let _ = stream.pause_stream();
                                                sh.stream_running.store(false, Ordering::SeqCst);
                                            }
                                        }
                                        sink = Some(s);
                                        sh.has_sink.store(true, Ordering::SeqCst);
                                        if resume {
                                            sh.audio_interrupted.store(false, Ordering::SeqCst);
                                        }
                                        log_line(&format!(
                                            "rebuild stream ok: resume={} at={at:.1}/{dur:.1} remote={remote}",
                                            resume as u8
                                        ));
                                    }
                                    Ok(Err(e)) => {
                                        *sh.error.lock().unwrap_or_else(|e| e.into_inner()) = Some(e.clone());
                                        sh.audio_interrupted.store(false, Ordering::SeqCst);
                                        #[cfg(target_os = "ios")]
                                        {
                                            let _ = stream.pause_stream();
                                            sh.stream_running.store(false, Ordering::SeqCst);
                                        }
                                        log_line(&format!("rebuild stream: reload failed: {e}"));
                                    }
                                    Err(_) => {
                                        sh.audio_interrupted.store(false, Ordering::SeqCst);
                                        #[cfg(target_os = "ios")]
                                        {
                                            let _ = stream.pause_stream();
                                            sh.stream_running.store(false, Ordering::SeqCst);
                                        }
                                        log_line("rebuild stream: decoder panicked");
                                    }
                                }
                            }
                            Err(e) => {
                                /* 新流都开不出来：保留标记，下次 resume 再试一次 */
                                sh.audio_interrupted.store(true, Ordering::SeqCst);
                                *sh.error.lock().unwrap_or_else(|e| e.into_inner()) =
                                    Some("音频输出设备不可用".into());
                                log_line(&format!("rebuild stream FAILED: {e}"));
                            }
                        }
                    }
                    Ok(Cmd::Stop) => {
                        sh.sleep_stopped.store(false, Ordering::SeqCst);
                        /* 真停了：状态式保活也不许再接管 */
                        sh.want_play.store(false, Ordering::SeqCst);
                        clear_pending_fields(&sh);
                        reset_relay_targets(&sh, true);
                        sh.hold_spent.store(false, Ordering::SeqCst);
                        if let Some(s) = sink.take() {
                            s.stop();
                        }
                        sh.has_sink.store(false, Ordering::SeqCst);
                        *sh.position_base.lock().unwrap_or_else(|e| e.into_inner()) = 0.0;
                        *sh.played.lock().unwrap_or_else(|e| e.into_inner()) = (0.0, Instant::now());
                        *sh.started_at.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        *sh.duration.lock().unwrap_or_else(|e| e.into_inner()) = 0.0;
                        *sh.track.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        sh.index.store(usize::MAX, Ordering::SeqCst);
                        sh.playing.store(false, Ordering::SeqCst);
                        sh.ended.store(false, Ordering::SeqCst);
                        sh.auto.store(-1, Ordering::SeqCst);
                        sh.relayed.store(-1, Ordering::SeqCst);
                        sh.seeking.store(false, Ordering::SeqCst);
                        sh.spectrum.clear();
                        /* 停了就别再保活（卡片本来就撤了，留着只会白耗电） */
                        sh.pause_hold_until.store(0, Ordering::SeqCst);
                        /* iOS：停了就别再渲染静音（卡片已撤，但系统仍会认定「在出声」） */
                        #[cfg(target_os = "ios")]
                        {
                            let _ = stream.pause_stream();
                            sh.stream_running.store(false, Ordering::SeqCst);
                        }
                    }
                    Ok(Cmd::Seek(secs)) => {
                        /*
                         * 换歌/自愈等源期间的 seek 直接忽略。
                         *
                         * 此刻 `playing=false`，旧 sink 停在上一首；照常走下面
                         * 会 `try_seek`/重载旧歌，最后又因为「进来时是暂停」把
                         * AudioUnit 停回去。2026-12-21 日志里正是这一下把后台
                         * 静默保活掐断：5676 seek 之后进程被系统挂起 105 秒，
                         * 正在飞的 relay 取链线程一起冻住，接歌拖到回前台才完成。
                         */
                        if sh.relay_waiting.load(Ordering::SeqCst)
                            || sh.relay_target.load(Ordering::SeqCst) != usize::MAX
                            || sh.relay_inflight.load(Ordering::SeqCst) > 0
                        {
                            log_line(&format!(
                                "seek ignored: relay 换歌/等源中 target={secs:.2}s"
                            ));
                            sh.seeking.store(false, Ordering::SeqCst);
                            continue;
                        }
                        // 计时：拖动/点进度条到出声之间到底花了多久，日志里能直接看到
                        watch = OutputWatch::default();
                        sh.media_moving.store(false, Ordering::Relaxed);
                        let seek_t0 = Instant::now();
                        let dur = *sh.duration.lock().unwrap_or_else(|e| e.into_inner());
                        let target = secs.clamp(0.0, if dur > 0.0 { dur } else { secs.max(0.0) });
                        sh.seeking.store(true, Ordering::SeqCst);
                        /*
                         * iOS：**seek 期间必须让 AudioUnit 跑着。**
                         *
                         * rodio 的 `Sink::try_seek` 是阻塞语义——它把 seek 单子塞进
                         * mixer 的 `controls.seek`，然后 `feedback.recv()` **等音频
                         * 回调**把单子办完再叫醒它（vendor/rodio/src/sink.rs）。
                         * 而我们在暂停时把流真停了（见 `Cmd::Pause`，为的是让系统卡
                         * 的按钮翻对）。流停着 = 回调不来 = 这一句永不返回 → 整个音频
                         * 线程就此卡死，此后 play / resume / seek / 音量全部排在通道里
                         * 没人执行：用户锁屏拖一下进度条，歌就再也放不起来
                         * （2026-11-29 iOS 实报；日志里 2.28s 那次 seek 成功之后，
                         * 后面 101.2s / 105.6s 两次 seek 一行都没记，位置冻在 2.6s，
                         * 紧接着 `resumefail ... tries=2`）。
                         *
                         * 处理：进来先无条件 `play_stream()`（cpal 内部幂等），
                         * 办完再按进来时的状态停回去。此刻 sink 是 paused 的，起流只会
                         * 渲染静音，用户听不到任何东西。
                         */
                        #[cfg(target_os = "ios")]
                        let (was_paused, audio_ready) = {
                            let paused = !sh.playing.load(Ordering::SeqCst);
                            let ready = match stream.play_stream() {
                                Ok(()) => true,
                                Err(e) => {
                                    /*
                                     * 起不来就**别碰 seek**：`try_seek` 会一直等音频
                                     * 回调，一卡就是整条音频线程（见上面那段）。
                                     * 位置照记（下面统一写），下次重建流时会从这里续上。
                                     */
                                    log_line(&format!("seek: start audio unit FAILED: {e}"));
                                    false
                                }
                            };
                            (paused, ready)
                        };
                        #[cfg(not(target_os = "ios"))]
                        let audio_ready = true;
                        let mut done = false;
                        let mut reloaded = false;
                        if audio_ready {
                            if let Some(s) = sink.as_ref() {
                                if s.try_seek(Duration::from_secs_f64(target)).is_ok() {
                                    done = true;
                                }
                            }
                        }
                        if !done && audio_ready {
                            reloaded = true;
                            // 兜底：按目标位置重开解码器（在线曲目就重新拉流）
                            if let Some(path) = sh.track.lock().unwrap_or_else(|e| e.into_inner()).clone() {
                                if let Some(old) = sink.take() {
                                    old.stop();
                                }
                                let remote = sh.remote.load(Ordering::SeqCst);
                                let reloaded = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                                    if remote {
                                        load_remote(&mixer, &path, &sh, dur)
                                    } else {
                                        load(&mixer, &path, &sh, dur)
                                    }
                                }));
                                if let Ok(Ok(s)) = reloaded {
                                    let _ = s.try_seek(Duration::from_secs_f64(target));
                                    if sh.playing.load(Ordering::SeqCst) {
                                        s.play();
                                    }
                                    sink = Some(s);
                                    sh.has_sink.store(true, Ordering::SeqCst);
                                }
                            }
                        }
                        *sh.position_base.lock().unwrap_or_else(|e| e.into_inner()) = target;
                        /* seek 之后 Sink 内部位置已经跳到 target，这里同步一份，
                           免得两次采样之间的快照还报旧值 */
                        *sh.played.lock().unwrap_or_else(|e| e.into_inner()) = (target, Instant::now());
                        if sh.playing.load(Ordering::SeqCst) {
                            *sh.started_at.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
                        }
                        sh.seeking.store(false, Ordering::SeqCst);
                        log_line(&format!(
                            "seek {target:.2}s ok={done} reload={reloaded} remote={} {}ms",
                            sh.remote.load(Ordering::SeqCst),
                            seek_t0.elapsed().as_millis()
                        ));
                        /*
                         * 进来时是暂停：seek 办完把硬件停回去，别让系统以为我们在出声。
                         *
                         * 这里**不再看 `pause_hold_until`**：暂停就是暂停，输出必须
                         * 停着——上面为了办 seek 临时把 AudioUnit 拉起来了，系统会
                         * 据此把卡画成「正在播放」。停回去之后当场按真值重推一次，
                         * 用户「暂停着在锁屏拖进度条」也不会把卡拖成播放态。
                         */
                        #[cfg(target_os = "ios")]
                        if was_paused {
                            let _ = stream.pause_stream();
                            sh.stream_running.store(false, Ordering::SeqCst);
                            crate::smtc::refresh_state(false, target, dur);
                        }
                    }
                    Ok(Cmd::SetVolume(v)) => {
                        let c = v.clamp(0.0, 1.0);
                        *sh.volume.lock().unwrap_or_else(|e| e.into_inner()) = c;
                        if let Some(s) = sink.as_ref() {
                            s.set_volume(c);
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }

                // 曲终检测（~150ms 粒度）：声明在播但 sink 已放空
                // 顺带采样「声卡位置」——歌词、进度条都以它为准（见 Shared::played）
                if last_tick.elapsed() >= Duration::from_millis(150) {
                    last_tick = Instant::now();
                    /*
                     * 后台待播目标接力（2026-12-25「切歌单播放，立马锁屏，加载不出来」）：
                     *
                     * 前端取链前已把目标下标交给原生（`pending`），WS 冻住后这里按目标
                     * 调 relay 现场取链。`playing=true` 时说明旧歌还在响——900ms 的
                     * `HaltForSwitch` 定时器在后台没跑到；先把旧歌按住，下一拍再交
                     * pending。所有条件都满足才动，用户暂停 / 让路（want_play=false）
                     * / 正在飞别的 relay 时一律不抢。
                     */
                    let pend = sh.pending_target.load(Ordering::SeqCst);
                    if pend != usize::MAX
                        && sh.pending_want.load(Ordering::SeqCst)
                        && sh.want_play.load(Ordering::SeqCst)
                        && sh.app_bg.load(Ordering::SeqCst)
                        && sh.pause_hold_until.load(Ordering::SeqCst) == 0
                        && sh
                            .pause_at
                            .lock()
                            .map(|g| g.is_none())
                            .unwrap_or(false)
                    {
                        if sh.playing.load(Ordering::SeqCst) {
                            let now = now_ms();
                            let at = sh.pending_try_at.load(Ordering::SeqCst);
                            if at == 0 || now >= at {
                                sh.pending_try_at
                                    .store(now.saturating_add(300), Ordering::SeqCst);
                                log_line(&format!(
                                    "pending: 后台新目标 idx={pend} 先停旧歌 idx={}",
                                    sh.index.load(Ordering::SeqCst)
                                ));
                                let _ = tx_self.send(Cmd::HaltForSwitch {
                                    duration_hint: 0.0,
                                });
                            }
                        } else {
                            let _ = try_pending_relay(&sh, &tx_self, true);
                        }
                    }
                    let playing = sh.playing.load(Ordering::SeqCst);
                    let empty = sink.as_ref().map(|s| s.empty()).unwrap_or(true);
                    let ticket = sh.recovery_ticket();
                    let eligible = playing && !empty && sh.can_recover(ticket)
                        && sh.want_play.load(Ordering::SeqCst)
                        && !sh.seeking.load(Ordering::SeqCst)
                        && !sh.audio_interrupted.load(Ordering::SeqCst)
                        && !sh.rebuilding.load(Ordering::SeqCst);
                    if !eligible {
                        watch.suspend();
                    }
                    if let Some(s) = sink.as_ref().filter(|_| playing) {
                        let output = s.get_pos();
                        let media = f64::from_bits(sh.media_position.lock()
                            .unwrap_or_else(|e| e.into_inner()).load(Ordering::Relaxed));
                        {
                            let mut played = sh.played.lock().unwrap_or_else(|e| e.into_inner());
                            sh.media_moving.store(media > played.0, Ordering::Relaxed);
                            *played = (media, Instant::now());
                        }
                        if pos_log && pos_log_at.elapsed() >= Duration::from_secs(2) {
                            pos_log_at = Instant::now();
                            log_line(&format!("pos media={media:.3} output={:.3}", output.as_secs_f64()));
                        }
                        if eligible && watch.stalled(output, media, Instant::now()) {
                            if crate::smtc::other_audio_playing() {
                                watch = OutputWatch::default();
                                continue;
                            }
                            log_line(&format!("stall output idx={} media={media:.2} -> rebuild", ticket.index));
                            let _ = tx_self.send(Cmd::RebuildStream {
                                ticket, start_at: media, cause: RebuildCause::Stall,
                            });
                        }
                    }
                    /*
                     * 断点存档：进程被 iOS 回收之后，下次打开靠它接着上次的位置。
                     *
                     * 必须在音频线程里写——前端 JS 后台冻着的时候它那条根本跑不到，
                     * 而「被杀前最后几秒」恰恰只有这里在跑（内部按 3 秒节流）。
                     */
                    /*
                     * 换歌取链挂起期间不写断点：此刻 `index` 还是旧歌，`duration`
                     * 已被 `HaltForSwitch` / `Cmd::Play` 换成新歌提示值，位置也被
                     * 归零，写出去就是一份「旧下标 + 新时长」的畸形快照。
                     * 保留上一份有效进度比写坏它有用得多。
                     */
                    if sh.relay_target.load(Ordering::SeqCst) == usize::MAX {
                        let (p, _) = *sh.played.lock().unwrap_or_else(|e| e.into_inner());
                        let dur_s = *sh.duration.lock().unwrap_or_else(|e| e.into_inner());
                        crate::resume::note(sh.index.load(Ordering::SeqCst), p, dur_s, playing);
                    }
                    if playing && empty && sh.want_play.load(Ordering::SeqCst) {
                        /*
                         * 曲终那一刻的**全部判据**一行记完。
                         *
                         * 「后台放完一首就停」这类问题，光看提示猜不出来到底是
                         * 没有下一首（表空/链空）、还是接上了没出声。这一行直接
                         * 给出：位置/时长（真放完了还是被掐断）、表里几首、链里几首、
                         * 原生上一轮接到的下标。
                         */
                        let (pos0, _) = *sh.played.lock().unwrap_or_else(|e| e.into_inner());
                        let dur0 = *sh.duration.lock().unwrap_or_else(|e| e.into_inner());
                        log_line(&format!(
                            "end idx={} pos={pos0:.2}/{dur0:.2} pf={} chain={} auto={} relayed={} remote={}",
                            sh.index.load(Ordering::SeqCst),
                            sh.prefetch.lock().map(|q| q.len()).unwrap_or(0),
                            sh.chain.lock().map(|c| c.items.len()).unwrap_or(0),
                            sh.auto.load(Ordering::SeqCst),
                            sh.relayed.load(Ordering::SeqCst),
                            sh.remote.load(Ordering::SeqCst),
                        ));
                        sh.playing.store(false, Ordering::SeqCst);
                        sh.spectrum.clear();
                        /*
                         * **曲终先别停 AudioUnit —— 这是「后台一直加载不出来」的真凶。**
                         *
                         * 以前这里无条件 `pause_stream()`，为的是「播完就停」时锁屏
                         * 按钮别停在 ⏸。代价是：iOS 一旦没有音频输出就**把整个进程
                         * 挂起**，后台 relay 取链线程、8 秒看门狗、所有计时全被冻住，
                         * 直到用户把 App 拎到前台才一起醒来。
                         *
                         * 2026-12-04 13:00 日志正是这个样子：`end idx=7 pos=5.44/254.00`
                         * 之后整整 43 分钟一行日志都没有，用户一亮屏，看门狗立刻打印
                         * 「relay 8s 没接上」、`pick` 两秒内就成功——同一张网络，
                         * 后台冻着 / 前台秒回。用户的原话：
                         * 「在后台听歌，那首歌一直加载不出来，打开应用立马就加载出来了」。
                         *
                         * 现在曲终保持输出（渲染静音）把进程吊住，接上下一首
                         * 由 `Cmd::Play` 直接接管；真要停的时候（定时关闭 / 接不上 /
                         * 用户暂停）在各自分支里再停硬件。空转有 `HOLD_MS` 上限，
                         * 到点由主循环收手，不会一直耗电。
                         */
                        #[cfg(target_os = "ios")]
                        {
                            sh.hold_until.store(now_ms() + HOLD_MS, Ordering::SeqCst);
                            /*
                             * 曲终 = 队列确实在往前走，保活额度重新给满。
                             * 不给的话：上一轮「到点收手」留下的 hold_spent 会一直
                             * 挂着，后面每次接歌失败都不会再保活——一首歌没接上，
                             * 后面全程都可能被冻。
                             */
                            sh.hold_spent.store(false, Ordering::SeqCst);
                        }
                        let idx0 = sh.index.load(Ordering::SeqCst);
                        let short = dur0 > 45.0 && pos0 + 15.0 < dur0;
                        /*
                         * **短曲终（流被掐断）不是真放完：位置钉在断点，绝不甩到末尾。**
                         *
                         * 2026-12-16 21:18 实锤：被打断后锁屏点播放，重建出来的流 0.7 秒后
                         * 因断网报空 → 这里把位置写成 dur0=292 → 锁屏进度条瞬间跑到末尾；
                         * 接着前端 silent-end 看见「暂停 + 贴在末尾」4 秒后自动切下一首并
                         * 起播。用户看到的「点播放 → 进度条跑最后 → 打开就暂停 → 跳下一首」
                         * 三步全由这一行串起来。断流只停断点等重取 / 用户再点播放；只有
                         * 真曲终才落 dur。
                         */
                        let rest_pos = end_resting_pos(short, pos0, dur0);
                        *sh.position_base.lock().unwrap_or_else(|e| e.into_inner()) = rest_pos;
                        *sh.played.lock().unwrap_or_else(|e| e.into_inner()) = (rest_pos, Instant::now());
                        *sh.started_at.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        /*
                         * **定时关闭「播完这首」：曲终就是「播完」的准点。**
                         *
                         * 不接下一首、不取链，直接把 `ended` 推给前端（界面的
                         * 播放态跟着停）。放在「问预告表」之前：晚一步就会先把
                         * 下一首接上、响半秒再被暂停——用户听到的是「停是停了，
                         * 但切了一首」。
                         */
                        if crate::sleep::stop_after_track() {
                            sh.cancel_recovery();
                            apply_pause_intent(&sh, true);
                            sh.sleep_stopped.store(true, Ordering::SeqCst);
                            sh.auto.store(-1, Ordering::SeqCst);
                            sh.relayed.store(-1, Ordering::SeqCst);
                            sh.ended.store(false, Ordering::SeqCst);
                            /* 真的要停：收掉保活，把硬件停干净（锁屏卡跟着收） */
                            #[cfg(target_os = "ios")]
                            {
                                sh.hold_until.store(0, Ordering::SeqCst);
                                let _ = stream.pause_stream();
                                sh.stream_running.store(false, Ordering::SeqCst);
                            }
                            log_line("sleep: end-of-track -> stop");
                            continue;
                        }
                        /*
                         * **短曲终：流被掐断，不是真的放完了。**
                         *
                         * 2026-12-04 两次实测：`end idx=1 pos=21.57/178.20`、
                         * `end idx=7 pos=5.44/254.00` —— 元数据 178 / 254 秒，
                         * 20 秒、5 秒就报 EOF（服务端提前关连接，或缓存片段残缺）。
                         * 以前一律当「放完了」直接接下一首，用户听到的就是
                         * 「这首歌放了五秒就没了，然后卡住」。
                         *
                         * 这里先拿**同一个源**从断点重开，连断两次才认命往下走。
                         * 门槛（≤45 秒的歌不管、离结尾还差 15 秒以上）是照着
                         * 「真歌不会这样收尾」定的，正常的短歌/彩蛋不受影响。
                         *
                         * **别再要求「至少播过 3 秒」**：2026-12-06 又抓到两连跳
                         * `end idx=1 pos=1.83/215.00` → `auto -> idx=2` →
                         * `end idx=2 pos=1.06/158.00` → `auto -> idx=3`。两首都只响
                         * 一两秒就报 EOF（拉流被服务端提前关掉），旧门槛把它们当成
                         * 真曲终，于是一首接一首地跳。真歌不会在一两秒处结束：只要
                         * 离结尾还差 15 秒以上，就按断流处理，先同曲续播。
                         */
                        {
                            if short {
                                /* 流被系统/网络提前掐断：给后面的 relay_fail 留网络证据 */
                                crate::srchost::mark_stream_net_fail();
                                let n = {
                                    let mut g = sh.short_end.lock().unwrap_or_else(|e| e.into_inner());
                                    if g.0 != idx0 {
                                        *g = (idx0, 0);
                                    }
                                    g.1 += 1;
                                    g.1
                                };
                                let src = sh.cur_src.lock().ok().and_then(|g| g.clone());
                                /*
                                 * **第二次还在断 = 换一条链。**
                                 *
                                 * 2026-12-08 日志：一首歌在 7.1s / 7.7s / 8.4s 连断
                                 * 三次，每次都从断点续播，第三次才被认作曲终，接着
                                 * 52 秒空档。同一个 URL 在同一个位置断，说明服务端
                                 * 那份文件本身是坏的（坏分段 / 试听截断），在它上面
                                 * 反复 seek 只是重复撞墙。重新问一次平台，往往拿到的是
                                 * 另一台 CDN 的地址。
                                 *
                                 * 换源失败就退回老办法（同链续播），最多还是三次。
                                 */
                                if n == 2
                                    && respawn_from_other_source(&sh, &tx_self, idx0, pos0, dur0)
                                {
                                    continue;
                                }
                                if n <= 2 {
                                    if let Some(src) = src {
                                        log_line(&format!(
                                            "end short idx={idx0} pos={pos0:.2}/{dur0:.2} n={n} -> 同曲从断点续播"
                                        ));
                                        let _ = tx_self.send(Cmd::Play {
                                            src,
                                            index: idx0,
                                            duration_hint: dur0,
                                            start_at: pos0,
                                            autoplay: true,
                                            /* 流断自救：内部动作，不带代号 */
                                            epoch: 0,
                                            continuation: Some(ticket),
                                        });
                                        continue;
                                    }
                                } else if let Ok(mut g) = sh.short_end.lock() {
                                    *g = (idx0, 0);
                                    log_line(&format!(
                                        "end short idx={idx0} 连续 {n} 次都断 -> 认作真曲终"
                                    ));
                                }
                            } else if let Ok(mut g) = sh.short_end.lock() {
                                /* 真曲终：清掉记账，下一首重新数 */
                                if g.0 != idx0 {
                                    *g = (idx0, 0);
                                }
                            }
                        }
                        /*
                         * **先问预告表：有下一首就自己接，不交给前端。**
                         *
                         * iOS 在后台会把 WebView 的 JS 冻住，`ended` 推过去没人接，
                         * 用户听到的就是「放完这首就停」。
                         */
                        let next = take_next_prefetch(&sh);
                        if let Some(n) = next {
                            let src = match (&n.url, &n.path) {
                                (Some(u), _) if !u.is_empty() => TrackSrc::Url(u.clone()),
                                (_, Some(p)) if !p.is_empty() => TrackSrc::File(p.clone()),
                                _ => TrackSrc::Url(String::new()),
                            };
                            if !src.as_str().is_empty() {
                                /* auto/relayed 互斥：走直链接歌就清掉上一轮 relay 的残留 */
                                sh.relayed.store(-1, Ordering::SeqCst);
                                sh.auto.store(n.index as i64, Ordering::SeqCst);
                                /*
                                 * 系统媒体卡片（锁屏 / 控制中心）现在就换歌名：
                                 * 等前端醒来再换的话，新歌已经响着、卡片还挂在上一首。
                                 */
                                card_for_parts(
                                    n.id.clone(),
                                    n.title.clone(),
                                    n.artist.clone(),
                                    n.album.clone(),
                                    n.cover.clone(),
                                    n.duration,
                                    n.index,
                                    0.0,
                                    fav_of(&n.title, &n.artist, n.fav),
                                );
                                log_line(&format!("auto -> idx={} \"{}\"", n.index, n.title));
                                let _ = tx_self.send(Cmd::Play {
                                    src,
                                    index: n.index,
                                    duration_hint: n.duration,
                                    start_at: 0.0,
                                    autoplay: true,
                                    /* 曲终自动接下一首：内部动作，不带代号 */
                                    epoch: 0,
                                    continuation: Some(ticket),
                                });
                                continue;
                            }
                        }
                        /*
                         * **表里没有下一首的直链了 —— 原生自己现场取链。**
                         *
                         * 这是「无限后台」的关键一步：直链表是 JS 事先算好递过来的，
                         * 后台 JS 被冻住就不会再补；原生内嵌 QuickJS 跑同一批音源脚本，
                         * 所以只要网络在，链条就能一直往下接。
                         *
                         * 关键：走 relay 前必须清掉 `auto`。auto/relayed 是两条互斥
                         * 的接歌路径，前端 `Math.max(auto, relayed)` 靠「只有一个 >= 0」
                         * 判断当前在播哪首。上一轮 auto 接歌写下的下标若残留，relay
                         * 这轮取链还没完成时前端会拿旧的 auto 把队列拉回去——用户看到
                         * 的就是「锁屏上歌名和正在播的对不上」（2026-11-25 app(3).log：
                         * end idx=23 auto=22 relayed=23，auto=22 是上一轮的残留）。
                         */
                        sh.auto.store(-1, Ordering::SeqCst);
                        if relay_next(&sh, &tx_self) {
                            /*
                             * relay 这一轮可能跑很久：5 条脚本各 30 秒预算，
                             * 最坏 150 秒以上（2026-12-04 日志实测 190 秒还没回来）。
                             * 保活从这一刻重新计时，别让曲终时那 120 秒先到点 ——
                             * 一到点就 `pause_stream`，iOS 立刻挂起整个进程，
                             * 正在跑的那一轮 relay 也跟着冻住（`end: 静默保活 120s
                             * 到点没接上` 之后整整 84 秒零日志，就是这个形状）。
                             */
                            #[cfg(target_os = "ios")]
                            sh.hold_until.store(now_ms() + HOLD_MS, Ordering::SeqCst);
                            /*
                             * **现场取链不能是「无声等到底」。**
                             *
                             * 2026-12-03 11:34 实测：第 9 首的预告两轮探活都失败，
                             * 曲终走 relay 现场取链，`host.resolve` 跑了 3 分多钟
                             * 还没回来（5 条脚本 × 30 秒预算，全在超时边缘）。这段
                             * 时间里 `playing=false`、`ended` 没置、`error` 也没有，
                             * 前端唯一能用的「卡死检测」要求 `playing=true`——谁都
                             * 不管，用户听到的就是「放着放着停了」。
                             *
                             * 看门狗不能抢跑：
                             *   · 2026-12-18 日志：relay 还在取链（12s 预算），
                             *     8 秒就 `end: relay 8s 没接上 -> 立 ended 交给前端`，
                             *     前端立刻 `advance` + `startLoad`，和原生同时取链
                             *     ——两边的结果互相顶掉，用户听到的是「切歌卡一下
                             *     又停」；而且 `ended` 抢先置位会把还在飞的 relay
                             *     结果作废，白烧一轮预算。
                             *   · 所以现在看门狗**先看 `relay_inflight`**：有取链
                             *     线程在跑就继续等（每 2 秒看一次，最多 24 秒）；等它
                             *     真回来（成功会出声 / 失败会自己走 relay_fail 的重试
                             *     或立 ended）。只有既没在飞、又没出声、也没人接手，
                             *     才由看门狗补一个 `ended` 交棒。
                             */
                            let sh3 = sh.clone();
                            let gen3 = sh.load_gen.load(Ordering::SeqCst);
                            let idx3 = sh.index.load(Ordering::SeqCst);
                            std::thread::spawn(move || {
                                for _ in 0..12 {
                                    std::thread::sleep(std::time::Duration::from_secs(2));
                                    if sh3.load_gen.load(Ordering::SeqCst) != gen3 {
                                        return;
                                    }
                                    if sh3.playing.load(Ordering::SeqCst) {
                                        return;
                                    }
                                    if sh3.index.load(Ordering::SeqCst) != idx3 {
                                        return;
                                    }
                                    /*
                                     * relay 已经自己收尾（立了 ended 或留着挂起目标在
                                     * 等源自愈）：不用再补刀，也别把看门狗跑成空转。
                                     */
                                    if sh3.ended.load(Ordering::SeqCst)
                                        || sh3.retry_generation.load(Ordering::SeqCst) == gen3
                                    {
                                        return;
                                    }
                                    /* relay 还在取链 / 探活：别和它抢 */
                                    if sh3.relay_inflight.load(Ordering::SeqCst) > 0 {
                                        continue;
                                    }
                                    /*
                                     * 挂起目标仍在（relay 线程刚把 `Cmd::Play` 塞进通道
                                     * 还没被取走，或终态挂在自愈目标上）：补立 `ended`
                                     * 会让前端从旧 index 抢先去换歌，直接收手。
                                     */
                                    if sh3.relay_target.load(Ordering::SeqCst) != usize::MAX {
                                        return;
                                    }
                                    /*
                                     * 没有在飞的 relay、也没出声：可能是 relay 刚
                                     * 失败并已自己置了 ended / 排了重试。已置就
                                     * 不用重复；没置才补一刀交棒。
                                     */
                                    if !sh3.ended.swap(true, Ordering::SeqCst) {
                                        log_line("end: relay 24s 没接上且无在飞取链 -> 立 ended 交给前端");
                                    }
                                    return;
                                }
                                /*
                                 * 24 秒还没走完正常退出：至少说明 relay 一直在飞；
                                 * 若此刻没有在飞取链，还是补一刀交棒，避免静音。
                                 */
                                if sh3.relay_inflight.load(Ordering::SeqCst) == 0
                                    && sh3.relay_target.load(Ordering::SeqCst) == usize::MAX
                                    && sh3.load_gen.load(Ordering::SeqCst) == gen3
                                    && sh3.index.load(Ordering::SeqCst) == idx3
                                    && !sh3.playing.load(Ordering::SeqCst)
                                    && !sh3.ended.swap(true, Ordering::SeqCst)
                                {
                                    log_line("end: relay 24s 看门狗兜底 -> 立 ended 交给前端");
                                } else {
                                    log_line("end: relay 看门狗超时（24s 仍有取链在飞）");
                                }
                            });
                            continue;
                        }
                        /*
                         * 链里根本没有下一项（前端没递原料，或者真放到队列末尾）：
                         * 再监听守也是空的，停掉保活让系统回收，别在后台空转。
                         */
                        #[cfg(target_os = "ios")]
                        {
                            sh.hold_until.store(0, Ordering::SeqCst);
                            let _ = stream.pause_stream();
                            sh.stream_running.store(false, Ordering::SeqCst);
                        }
                        sh.ended.store(true, Ordering::SeqCst);
                    }
                }
            }
        });

        Ok(Player { tx, shared })
    }

    pub fn play(&self, path: &str, index: usize, duration_hint: f64) -> Result<(), String> {
        self.play_from(path, index, duration_hint, 0.0, true, 0)
    }

    /// 从指定位置加载；autoplay=false 时停在 start_at（恢复上次播放状态用）
    pub fn play_from(
        &self,
        path: &str,
        index: usize,
        duration_hint: f64,
        start_at: f64,
        autoplay: bool,
        epoch: u64,
    ) -> Result<(), String> {
        self.send_play(TrackSrc::File(path.to_string()), index, duration_hint, start_at, autoplay, epoch)
    }

    /// 在线曲目：直链流式播放（HTTP Range，可拖进度）
    pub fn play_url(
        &self,
        url: &str,
        index: usize,
        duration_hint: f64,
        start_at: f64,
        autoplay: bool,
        epoch: u64,
    ) -> Result<(), String> {
        self.send_play(TrackSrc::Url(url.to_string()), index, duration_hint, start_at, autoplay, epoch)
    }

    fn send_play(
        &self,
        src: TrackSrc,
        index: usize,
        duration_hint: f64,
        start_at: f64,
        autoplay: bool,
        epoch: u64,
    ) -> Result<(), String> {
        /*
         * 迟到的旧播放先丢掉，**副作用一个都不能有**（与音频线程里那段判据一致）。
         *
         * 如果不先判：上一轮迟到的 `play_url` 会把刚点名的新 pending 清掉、把
         * `load_gen` 抬高，导致新一轮后台接管/relay 被误伤，而它自己又会在
         * 音频线程里被 `epoch < latest` 跳过——两边都没播。
         */
        if epoch > 0 && epoch_stale(&self.shared, epoch) {
            log_line(&format!(
                "play skipped idx={index} ep={epoch} < latest={}",
                self.shared.latest_epoch.load(Ordering::SeqCst)
            ));
            return Ok(());
        }
        /*
         * 任何**用户发起**的播放都清掉「原生自动接上一首」的标记。
         *
         * 这个标记是给前端对账用的（前端醒来发现队列下标和它不一致就跟着对齐）。
         * 用户自己点了别的歌，前一次自动接的那首就翻篇了——不清的话，前端下一次
         * 醒来会被一个过期的下标把队列拉回去。
         */
        self.shared.cancel_recovery();
        crate::smtc::clear_route_intent();
        self.shared.auto.store(-1, Ordering::SeqCst);
        self.shared.relayed.store(-1, Ordering::SeqCst);
        /* 前台 Play 到了：待播目标已兑现，别再让后台重复接管同一个目标 */
        clear_pending_fields(&self.shared);
        /*
         * 前端/用户发起的新一次播放：整轮失败的自愈预算重新给满；同时作废
         * 所有在飞的 relay 取链（后台接手的那一轮回来也得丢弃，不能顶掉这首）。
         */
        self.shared.relay_rounds.store(0, Ordering::SeqCst);
        self.shared.relay_cursor.store(usize::MAX, Ordering::SeqCst);
        self.shared.relay_target.store(usize::MAX, Ordering::SeqCst);
        self.shared.relay_waiting.store(false, Ordering::SeqCst);
        self.shared.load_gen.fetch_add(1, Ordering::SeqCst);
        /*
         * 发出去之前就把「最新代号」抬起来：音频线程可能正卡在上一条的建流里，
         * 等它抬头看这一条时，这里已经是最新值——它就能立刻作废。
         */
        if epoch > 0 {
            self.shared.latest_epoch.fetch_max(epoch, Ordering::SeqCst);
        }
        self.tx
            .send(Cmd::Play { src, index, duration_hint, start_at, autoplay, epoch, continuation: None })
            .map_err(|e| e.to_string())
    }

    /// 注入原生音源宿主（内嵌 QuickJS）。启动时调一次，失败就一直走前端那条路。
    pub fn set_host(&self, host: Arc<crate::srchost::ScriptHost>) {
        let _ = self.shared.host.set(host);
    }

    /// 换一份「接下来能播的歌 + 取链原料 + 音源脚本清单」。
    ///
    /// 前端在队列/音质变化时整份递过来。原生只在「直链表空了」时才用它现场取链，
    /// 平时不碰（前台 JS 自己会补表，配额留给它）。
    pub fn set_chain(&self, payload: crate::srchost::ChainPayload) {
        let sh = &self.shared;
        let pending_idx = sh.pending_target.load(Ordering::SeqCst);
        let pending_id = sh.pending_id.lock().map(|g| g.clone()).unwrap_or_default();
        let relay_idx = sh.relay_target.load(Ordering::SeqCst);
        let (same, empty, has_pending, has_relay) = {
            let Ok(mut c) = sh.chain.lock() else { return };
            let same = same_chain_items(&c, &payload);
            let empty = payload.items.is_empty();
            let has_pending = pending_idx != usize::MAX
                && chain_has_pending(&payload.items, pending_idx, &pending_id);
            let has_relay = relay_idx != usize::MAX
                && chain_has_pending(&payload.items, relay_idx, c.items.iter()
                    .find(|it| it.index == relay_idx).map_or("", |it| it.id.as_str()));
            *c = payload;
            (same, empty, has_pending, has_relay)
        };
        /*
         * 重复推同一张链（2026-12-25 事故：8061/8064 两次 items=25）：
         * 什么都不能动。否则会把刚开始的后台 pending 接管 / 在飞 relay 打断。
         */
        if same {
            return;
        }
        /*
         * 空链：可能只是 `clearChain` 之后、新链还没推来的中间态，也可能是
         * 切后台那一下递到一半。pending / relay_target 都保留，等下一份链；
         * 真正「换队列作废旧下标」由前端 `clear_pending_target(reset_relay)` 明确做。
         */
        if empty {
            return;
        }
        /* 非空的新链：还包含待播目标就保留；下标/曲目对不上就作废 */
        if pending_idx != usize::MAX && !has_pending {
            clear_pending_fields(sh);
            log_line(&format!(
                "chain 新队列不含 pending idx={pending_idx} -> 作废待播目标"
            ));
        }
        /* 挂起的上下曲目标同理：仅当新链里仍是同一项才保留，否则清掉并作废在飞 relay */
        if relay_idx != usize::MAX && !has_relay {
            reset_relay_targets(sh, true);
            if let Ok(mut v) = sh.recent_src.lock() {
                v.clear();
            }
            log_line(&format!(
                "chain 新队列不含 relay idx={relay_idx} -> 清掉挂起目标"
            ));
        } else {
            /*
             * 新队列的另一条时间线：游标 / 轮数 / 最近地址按旧下标算，作废旧账。
             * 挂起目标仍在（同下标且同曲）时保留 `relay_target`，在飞 relay 的
             * `load_gen` 不动——它正取的那一项还是这一首。
             */
            sh.relay_cursor.store(usize::MAX, Ordering::SeqCst);
            sh.relay_rounds.store(0, Ordering::SeqCst);
            if let Ok(mut v) = sh.recent_src.lock() {
                v.clear();
            }
        }
    }

    /// 换一份预告表（前端在「当前这首已经在放」之后递过来）。
    ///
    /// 首批替换整表，之后核对已交付的前缀，只追加尚未交付的歌曲。
    ///
    /// `base` = 这份表是从**第几首**往后算的（前端递表那一刻的队列下标）。
    /// 曲终要拿它和「当前真正在放的第几首」对一下——对不上说明用户动过队列
    /// （连点下一首 / 点了别的歌），这份表的队头已经不是下一首了，必须作废。
    pub fn set_prefetch(&self, items: Vec<PrefetchItem>, base: Option<usize>, previous: usize) {
        let sh = &self.shared;
        let base = base.unwrap_or(usize::MAX);
        let Ok(mut q) = sh.prefetch.lock() else { return };
        // 已经消费、换表或清空时，迟到的补表不得把队头放回来。
        if previous > 0 {
            if sh.pf_base.load(Ordering::SeqCst) != base || q.len() != previous
                || items.len() <= previous
                || !q.iter().zip(&items).all(|(a, b)| {
                    a.index == b.index && a.id == b.id && a.path == b.path && a.url == b.url
                })
            {
                return;
            }
            q.extend(items.into_iter().skip(previous));
        } else {
            q.clear();
            q.extend(items);
            sh.pf_base.store(base, Ordering::SeqCst);
        }
        sh.prefetch_changed.notify_all();
    }

    /// 用户按的暂停（界面 / 锁屏卡 / 耳机线控 / 托盘 / 画中画那颗键）。
    ///
    /// iOS 上这条会停掉 AudioUnit（**不再静音保活**）：系统「正在播放」卡的键
    /// 看真实音频输出，静音渲染会让它把暂停画成在播。只保持音频会话 active，
    /// 由系统保留暂停的 Now Playing（见 `Cmd::Pause { hold }` 与 `PAUSE_HOLD_MS`）。
    pub fn pause(&self) {
        self.shared.want_play.store(false, Ordering::SeqCst);
        self.shared.cancel_recovery();
        crate::smtc::clear_route_intent();
        /*
         * 用户暂停：前端交来的待播目标作废，同时作废在飞的 relay 取链
         * （否则取链线程回来照样发 `Cmd::Play`，pause 之后又自己响起来）。
         * 同步清一遍是必要的：IPC 命令与音频线程之间还有排队窗口。
         */
        clear_pending_fields(&self.shared);
        self.shared.load_gen.fetch_add(1, Ordering::SeqCst);
        let _ = self.tx.send(Cmd::Pause { hold: true });
    }

    /*
     * ---- 原生待播目标（pending）：前端在线取链前同步点名 ----
     */
    /// 前端开始在线取链时点名「我要播第 index 首」。
    ///
    /// · `epoch` 与 `play_url` 同源，旧轮次的迟到点名直接丢弃；
    /// · `want=true`（用户点名/自动续播）会把暂停姿态一并纠正：置 `want_play`、
    ///   清 `pause_at` / `pause_hold_until` / `hold_spent`。用户本来停在暂停态，
    ///   点歌后立刻锁屏——900ms 的 `HaltForSwitch` 定时器可能跟着 WebView 一起
    ///   冻住，这时不能再指望它去旧壳里改意图，必须在点名这一刻就改好。
    /// · `want=false`（暂停态预加载/恢复）只记目标，不动暂停锁，后台不会自动播。
    pub fn set_pending_target(&self, index: i64, epoch: u64, want: bool, id: String) {
        let sh = &self.shared;
        if index < 0 {
            clear_pending_fields(sh);
            log_line("pending: cleared by frontend");
            return;
        }
        if epoch > 0 && epoch_stale(sh, epoch) {
            log_line(&format!(
                "pending skipped idx={index} ep={epoch} < latest={}",
                sh.latest_epoch.load(Ordering::SeqCst)
            ));
            return;
        }
        if epoch > 0 {
            sh.latest_epoch.fetch_max(epoch, Ordering::SeqCst);
        }
        sh.cancel_recovery();
        let idx = index as usize;
        let old_id = sh.pending_id.lock().map(|g| g.clone()).unwrap_or_default();
        let same_idx = sh.pending_target.load(Ordering::SeqCst) == idx;
        /* 同下标但换了曲目（两条队列同下标撞车）不算同一个目标，必须重置旧账 */
        let same = same_idx && (old_id.is_empty() || id.is_empty() || old_id == id);
        sh.pending_target.store(idx, Ordering::SeqCst);
        sh.pending_epoch.store(epoch, Ordering::SeqCst);
        sh.pending_want.store(want, Ordering::SeqCst);
        sh.pending_at.store(now_ms(), Ordering::SeqCst);
        if let Ok(mut g) = sh.pending_id.lock() {
            if !same || !id.is_empty() {
                *g = id;
            }
        }
        if !same {
            /*
             * 新的点名 = 另一条时间线：上一轮挂起的上下曲目标、游标、旧快照里
             * 的 auto/relayed 都不能再代表「当前第几首」。在飞的 relay 用
             * `load_gen` 作废——如果它恰好先取完链，迟到结果会被丢掉。
             */
            sh.pending_try_at.store(0, Ordering::SeqCst);
            reset_relay_targets(sh, true);
        }
        if want {
            sh.want_play.store(true, Ordering::SeqCst);
            *sh.pause_at.lock().unwrap_or_else(|e| e.into_inner()) = None;
            sh.pause_hold_until.store(0, Ordering::SeqCst);
            sh.hold_spent.store(false, Ordering::SeqCst);
            sh.relay_waiting.store(false, Ordering::SeqCst);
        }
        log_line(&format!(
            "pending set idx={idx} ep={epoch} want={} id={} same={}",
            want as u8,
            sh.pending_id.lock().map(|g| g.clone()).unwrap_or_default(),
            same as u8
        ));
    }

    /// 换队列时前端显式清掉旧下标的目标（`clearChain` 配套）。
    ///
    /// `reset_relay=true` 同时作废挂起 target / 游标 / 在飞取链与最近播放地址；
    /// 空链本身不清 pending（见 `set_chain`），所以换队列的「作废」必须由这里
    /// 明确送达，不能靠 `set_chain` 猜。
    pub fn clear_pending_target(&self, reset_relay: bool) {
        clear_pending_fields(&self.shared);
        if reset_relay {
            reset_relay_targets(&self.shared, true);
            if let Ok(mut v) = self.shared.recent_src.lock() {
                v.clear();
            }
        }
        log_line(&format!(
            "pending clear reset_relay={}",
            reset_relay as u8
        ));
    }

    /// 带代号的暂停：迟到的旧暂停作废，接受的暂停把 `latest_epoch` 抬到这一轮。
    ///
    /// **为什么必须带代号**（2026-12-20 日志）：前端那时还是不管什么加载都挂
    /// 900ms 的「按住上一首」，自动续播放完《主角》后链还没回来，定时器就发来
    /// 一条 `pause why=load:ended`。旧实现无条件执行 `Cmd::Pause{hold:true}`：
    /// 写 `pause_at` / `want_play=false` / 停 AudioUnit——用户没按暂停，歌却停在
    /// 那里，50 分钟后回前台点播放也被当成「过时的 resume」。
    ///
    /// 现在前端也修了（自动续播不再按），但原生这侧仍要守住：`load:` 走
    /// [`Player::halt_for_switch`]，只有真正的用户暂停才进 `Cmd::Pause`。
    pub fn pause_with_epoch(&self, epoch: u64, why: &str) {
        if epoch_stale(&self.shared, epoch) {
            log_line(&format!(
                "pause skipped ep={epoch} < latest={} why={why}",
                self.shared.latest_epoch.load(Ordering::SeqCst)
            ));
            return;
        }
        if epoch > 0 {
            self.shared.latest_epoch.fetch_max(epoch, Ordering::SeqCst);
        }
        self.pause();
    }

    /// 换歌取链期间「先把上一首按住」：**不是用户暂停**。
    ///
    /// 只发 `Cmd::HaltForSwitch`：停旧 sink、位置时长归零，不写 `pause_at`、不碰
    /// `want_play` / `relay_target` / `hold_spent`，也不停 iOS AudioUnit（详见该命令
    /// 的注释；停输出会让后台进程被系统挂起、把正在回来的取链线程一起冻住）。
    /// 代号校验与 `Cmd::Play` 同款：已经被更新的操作顶掉的 halt 直接丢掉。
    pub fn halt_for_switch(&self, epoch: u64, why: &str) {
        if epoch_stale(&self.shared, epoch) {
            log_line(&format!(
                "halt skipped ep={epoch} < latest={} why={why}",
                self.shared.latest_epoch.load(Ordering::SeqCst)
            ));
            return;
        }
        if epoch > 0 {
            self.shared.latest_epoch.fetch_max(epoch, Ordering::SeqCst);
        }
        self.shared.cancel_recovery();
        log_line(&format!("halt[switch] ep={epoch} why={why}"));
        let _ = self.tx.send(Cmd::HaltForSwitch { duration_hint: 0.0 });
    }

    /// 不作保活的暂停：把音频让出去。
    ///
    /// 来电 / 别的 App 抢音频会话（中断 Began）、定时关闭到点、需要立刻静默的
    /// 场景走这条。真停 AudioUnit 之后 iOS 才会把会话完整交还给对方；
    /// 只 `sink.pause()` 会一直占着硬件，对方起播可能没声或被打断。
    pub fn pause_now(&self) {
        self.shared.want_play.store(false, Ordering::SeqCst);
        let _ = self.tx.send(Cmd::Pause { hold: false });
    }

    /// 后台 relay 是否还在取链 / 等源自愈（取链线程在飞、挂着目标、或已排重试）。
    pub fn relay_waiting(&self) -> bool {
        self.shared.relay_waiting.load(Ordering::SeqCst)
            || self.shared.relay_inflight.load(Ordering::SeqCst) > 0
            || self.shared.relay_target.load(Ordering::SeqCst) != usize::MAX
            || (self.shared.pending_target.load(Ordering::SeqCst) != usize::MAX
                && self.shared.pending_want.load(Ordering::SeqCst))
    }

    /// iOS：别的 App 让出音频后，给还在等源的 relay 重新续上静默保活。
    pub fn rearm_relay_hold(&self) {
        let _ = self.tx.send(Cmd::RearmRelayHold);
    }

    /// App 是不是在后台（iOS 由 `UIApplication` 通知维护，其它平台恒 false）。
    ///
    /// 用来判断「这时候还能不能指望前端」。WKWebView 在后台会把 `setTimeout`
    /// 冻住——IPC 回调还能跑，定时器不跑。凡是「等一会儿再接力」的逻辑放到前端，
    /// 在后台就等于没人接力。
    pub fn in_background(&self) -> bool {
        self.shared.app_bg.load(Ordering::SeqCst)
    }

    /// 「暂停态补推」还挂着（后台暂停后，进程被挂起前的那段时间）。
    ///
    /// 250ms 对表线程据此在**暂停**期间隔几秒补推一次系统卡：
    /// 暂停时我们已经停了音频输出（见 `Cmd::Pause`），系统可能在「输出刚停」
    /// 的过渡里把卡片推断成在播；补推能把暂停态写回去，也避免
    /// `MPNowPlayingInfoCenter` 那份字典长时间没人认领时被系统收走。
    /// 真被挂起后这条线程会停，卡片由系统按暂停的 Now Playing 保留。
    pub fn holding_pause(&self) -> bool {
        self.shared.pause_hold_until.load(Ordering::SeqCst) > 0
    }

    /// 原生自己接下一首（锁屏 / 控制中心 / 耳机线控按的「下一曲」）。
    ///
    /// 走的是曲终接歌那条 `relay` 通道：直链表里有货就直接播（本地文件连取链
    /// 都省了），没货就内嵌 QuickJS 现场取链，取链失败同方向跳过最多三首，
    /// 全废还有六轮 15 秒的自愈重试。返回 false = 手上连「下一项」都没有
    /// （原料链没递过来），调用方该回头找前端。
    ///
    /// **为什么不让前端做**：2026-12-05 的日志里，锁屏按下一曲 → 前端开始取链
    /// → 900ms 的「按住上一首」定时器把歌掐了 → 取链失败 → 「3 秒后跳下一首」
    /// 那个定时器**在后台永远不触发**（WKWebView 后台冻 setTimeout）。结果就是
    /// 「点了下一曲，没有下一曲，歌还停了」——卡在 68.8 秒一动不动。
    pub fn native_next(&self) -> bool {
        self.shared.cancel_recovery();
        relay_next_with_intent(&self.shared, &self.tx, true)
    }

    /// 原生自己接上一首。同 [`Player::native_next`]，方向反过来。
    pub fn native_prev(&self) -> bool {
        self.shared.cancel_recovery();
        relay_prev(&self.shared, &self.tx)
    }

    /// iOS：App 进/出后台（由 `UIApplication` 的通知观察调用）。
    ///
    /// 只写一个原子量，音频线程在处理暂停和每 200ms 的 tick 里读它：
    /// 后台暂停时记暂停态补推窗口，回到前台就收掉并重推一次真值。
    /// （暂停时**不再**靠静音渲染保活，见 `Cmd::Pause` 的注释。）
    pub fn set_background(&self, bg: bool) {
        self.shared.app_bg.store(bg, Ordering::SeqCst);
    }

    /// iOS：刚进后台，若当前是「用户暂停」状态就记一笔暂停态补推。
    ///
    /// 典型路径：前台按暂停（输出已停）→ 随手锁屏。这里**不再拉静音保活**，
    /// 只让对表线程在进程被挂起前补推暂停态；卡片本身由系统按暂停的
    /// Now Playing 保留（静音渲染会让系统把卡片画成「正在播放」）。
    pub fn hold_paused(&self) {
        let _ = self.tx.send(Cmd::HoldPause);
    }

    /// iOS：记下「被打断那一刻是不是在播」（见 `Shared::interrupt_resume`）。
    ///
    /// 必须在让路暂停入队前记录，避免音频线程先放下 want_play。
    ///
    /// 顺手记「这一轮反复几次」：距上次自己恢复不到 90 秒又被打断，就是同一轮
    /// 拉锯（典型场景：抖音在后台起播，我们抢回来它再踢）。看门狗拿这个数决定
    /// 还要不要抢第二次——抢回别人的音频本来就不该做。
    pub fn note_interruption(&self, was_playing: bool) {
        self.shared.cancel_recovery();
        let ticket = self.shared.recovery_ticket();
        let now = now_ms();
        let recovered = self.shared.interrupt_recovered_at.load(Ordering::SeqCst);
        if recovered != 0 && now.saturating_sub(recovered) < 90_000 {
            self.shared.interrupt_streak.fetch_add(1, Ordering::SeqCst);
        } else {
            self.shared.interrupt_streak.store(0, Ordering::SeqCst);
        }
        if was_playing && self.shared.want_play.load(Ordering::SeqCst) {
            *self.shared.interrupt_resume.lock().unwrap_or_else(|e| e.into_inner()) = Some(ticket);
        }
    }

    /// iOS：这一轮已经被打断几次了（0 = 第一次）。
    pub fn interrupt_streak(&self) -> u32 {
        self.shared.interrupt_streak.load(Ordering::SeqCst)
    }

    /// iOS：看门狗成功把播放接回来了，记时刻（后面的打断据此判断是不是同一轮）。
    pub fn mark_interrupt_recovered(&self) {
        self.shared
            .interrupt_recovered_at
            .store(now_ms(), Ordering::SeqCst);
    }

    /// iOS：中断结束，取走「要不要自己接回来」的意图（取一次就清）。
    pub(crate) fn take_interruption(&self) -> Option<RecoveryTicket> {
        self.shared.interrupt_resume.lock().unwrap_or_else(|e| e.into_inner()).take()
    }

    pub(crate) fn recover_interruption(&self, ticket: RecoveryTicket) -> bool {
        let sh = &self.shared;
        if !sh.can_recover(ticket) || !sh.has_sink.load(Ordering::SeqCst)
            || !sh.audio_interrupted.load(Ordering::SeqCst) || crate::smtc::other_audio_playing()
        {
            return false;
        }
        let start_at = sh.played.lock().unwrap_or_else(|e| e.into_inner()).0;
        self.tx.send(Cmd::RebuildStream { ticket, start_at, cause: RebuildCause::Interruption }).is_ok()
    }

    /// 标记「音频会话被系统打断过」（iOS AVAudioSession 中断）。
    ///
    /// 由远控层的中断观察回调调用。打下这个标记后，下一次 resume 会走
    /// `RebuildStream`——重建被系统停掉的 AudioUnit，而不是在死流上空转。
    pub fn mark_audio_interrupted(&self) {
        self.shared.audio_interrupted.store(true, Ordering::SeqCst);
    }

    /// iOS：记下「这一次打断从什么时候开始」，交给心跳当看门狗。
    ///
    /// 只记第一次：蓝牙断开期间 iOS 可能连发好几条 Began，每次都刷新时刻会让
    /// 看门狗永远等不到「够久」那一拍。
    pub fn mark_interrupt_begin(&self, now: u64) {
        let _ = self.shared.interrupt_at.compare_exchange(
            0,
            now,
            Ordering::SeqCst,
            Ordering::SeqCst,
        );
    }

    /// 心跳问：「该不该试一次自己把中断收尾了？」
    ///
    /// 返回 `Some(打断开始时刻)` = 可以试；`None` = 不用/还不到点。
    ///
    /// 为什么要等 `gap_ms` 才动手：Began 之后系统要几百毫秒才真正把会话还回来，
    /// 立刻去 `setActive` 十有八九失败，还会额外引出一条中断通知。
    /// 为什么每 `gap_ms` 才试一次：`setActive` 是跨进程调用，250ms 一拍地打
    /// 没有意义，8 秒内试四次足够。
    pub fn due_interrupt_recovery(&self, now: u64, gap_ms: u64) -> Option<u64> {
        if !self.shared.audio_interrupted.load(Ordering::SeqCst) {
            return None;
        }
        let since = self.shared.interrupt_at.load(Ordering::SeqCst);
        if since == 0 || now.saturating_sub(since) < gap_ms {
            return None;
        }
        let last = self.shared.interrupt_try_at.load(Ordering::SeqCst);
        if last != 0 && now.saturating_sub(last) < gap_ms {
            return None;
        }
        Some(since)
    }

    /// 看门狗记一笔「这次试过了」。
    pub fn mark_interrupt_try(&self, now: u64) {
        self.shared.interrupt_try_at.store(now, Ordering::SeqCst);
    }

    /// 只让看门狗收手，**保留** `audio_interrupted`（下次 resume 还要靠它重建流）。
    ///
    /// 收到系统那条 Ended 时用它：中断确实结束了，但输出流已经死了，
    /// 马上要 resume 的这一步必须走 RebuildStream。
    pub fn clear_interrupt_watch(&self) {
        self.shared.interrupt_at.store(0, Ordering::SeqCst);
        self.shared.interrupt_try_at.store(0, Ordering::SeqCst);
    }

    /// 被打断过、或者输出口变过（都意味着「这条输出流不可信」）。
    ///
    /// 远控层用它判断「状态帧里的 `playing` 是不是假的」：中断期间 AudioUnit
    /// 已被系统停用、拔耳机后输出被改道，两种情况下我们这边 `playing` 都还是
    /// true——只看它就会跳过恢复，用户按了播放却一点声没有。
    pub fn interrupted(&self) -> bool {
        self.shared.audio_interrupted.load(Ordering::SeqCst)
            || self.shared.route_flapped.load(Ordering::SeqCst)
    }

    /// 此刻是不是正在重建输出流（或刚重建完的那一小段）。
    ///
    /// 重建会重配音频会话，iOS 会为此回调一条「被打断」。那条路本来要
    /// `pause_now()` 把刚起来的播放停掉——它分不清「系统真打断」和
    /// 「我们自己重建」。这里给它一个判据：重建开始后的一小段时间里来的
    /// 中断一律忽略（`rebuilding` 精确覆盖进行中，`rebuild_at` 兜住
    /// 「刚重建完、回调才到」的尾部）。
    pub fn rebuilding_now(&self) -> bool {
        if self.shared.rebuilding.load(Ordering::SeqCst) {
            return true;
        }
        let at = self.shared.rebuild_at.load(Ordering::SeqCst);
        at > 0 && now_ms().saturating_sub(at) < 2500
    }

    /// 输出口变了（拔耳机 / 蓝牙断开 / 重新接上）：下次 resume 重建输出流。
    ///
    /// 由 250ms 心跳轮询调用，见 `smtc::route_flap`。
    pub fn note_route_flap(&self) {
        self.shared.route_flapped.store(true, Ordering::SeqCst);
    }

    /// 恢复播放。返回值 = 「原生手里到底有没有播放器」。
    ///
    /// 为什么要回这一个 bool：音频线程里的 `sink` 被 Stop 收掉、或者上一轮加载
    /// 失败时，`Cmd::Resume` 落下去是**静默空操作**。前端如果照旧等状态帧，
    /// 就是「转一圈又回到暂停」；等 900ms 回查超时再推倒重来，用户听到的是
    /// 「咔一下、转圈、又从头放一遍」（2026-11-24 反馈）。
    /// 直接把这个答案交回去，前端可以当场决定：能 resume 就 resume，不能就重新加载。
    pub fn resume(&self) -> bool {
        self.shared.cancel_recovery();
        /*
         * **换歌挂起中（卡已换、链还在取）：什么都不做。**
         *
         * `HaltForSwitch` 已经把上一首停住、`sink` 还挂着。这时候要是走下面的
         * 重建 / resume，`RebuildStream` 会把 `cur_src`（上一首）重新加载起来
         * ——卡上是新歌、耳朵里又响上一首。等 `Cmd::Play` 落地自己会起播；
         * 期间来的系统 resume / 来电恢复一律不接。
         *
         * `audio_interrupted` / `route_flapped` 不在这里消费：取到链的
         * `Cmd::Play` 会看 `audio_interrupted` 决定要不要重建；`route_flapped`
         * 留给下一轮真正的 resume。
         */
        /*
         * 前端点名了一首还在取链（pending）：用户此刻按播放 = 现在就要听这一首，
         * 绝不能把 `sink` 里停着的**上一首**放出来（卡上是新歌、耳朵里是旧歌）。
         * 交给音频线程按 pending 目标接管：链就绪就直接 relay，否则保留 pending
         * 等链 / 后台 tick；`Cmd::Resume` 处理完不会碰旧 sink。
         */
        if self.shared.pending_target.load(Ordering::SeqCst) != usize::MAX {
            crate::srchost::clear_health_cooldown();
            let _ = self.tx.send(Cmd::Resume);
            return true;
        }
        let pending = self.shared.relay_target.load(Ordering::SeqCst);
        if pending != usize::MAX {
            if self.shared.relay_inflight.load(Ordering::SeqCst) > 0 {
                return self.shared.has_sink.load(Ordering::SeqCst);
            }
            /*
             * 等重试中的目标（没有在飞取链）：用户点播放 = 现在就重试这一首。
             * 以前这里一律直接 return，等待窗口里点播放毫无反应（被吞掉），
             * 用户只能干等 15/30 秒一轮的自愈。
             */
            crate::srchost::clear_health_cooldown();
            let _ = self.tx.send(Cmd::Resume);
            return self.shared.has_sink.load(Ordering::SeqCst);
        }
        /*
         * **用户点播放 = 明确的意图：清一次音源熔断冷却。**
         *
         * 熔断（连续网络失败 → 源冷静 5/10/20/30 分钟）是给后台自动接歌省时间
         * 的；断网期间所有源会被熔进冷却（2026-12-14 上午实测：网络死了约 70
         * 分钟，源全进 10 分钟熔断，网络恢复后用户按播放还背着冷却，照样
         * 「一首也放不了」）。resume 只会由用户意图（锁屏/耳机/界面点播放）或
         * 打断恢复走到，这里清掉冷却让本轮全量重试；真挂的源这一次失败会
         * 重新熔断，代价可控。
         */
        crate::srchost::clear_health_cooldown();
        let has = self.shared.has_sink.load(Ordering::SeqCst);
        if has {
            self.shared.sleep_stopped.store(false, Ordering::SeqCst);
            /*
             * iOS 被别的 App / 来电打断过：AudioUnit 已被系统停用，普通
             * `sink.play()` 救不回来（这正是「打断后再也播不起来、除非重启」
             * 的根因）。这一路改走重建输出流，从打断时的进度续上。
             *
             * **拔耳机 / 蓝牙断开走的是同一条**：那种情况下 cpal 的
             * `stream.playing` 还是 true，`play_stream()` 幂等空操作，于是
             * 「界面在播、进度在走、一点声没有」。判据不能靠通知（实测不来），
             * 靠 250ms 心跳轮询输出口的变化（`route_flapped`）。
             */
            let interrupted = self.shared.audio_interrupted.swap(false, Ordering::SeqCst);
            let flapped = self.shared.route_flapped.swap(false, Ordering::SeqCst);
            /*
             * **暂停状态下输出口变了：不必重建。**
             *
             * 暂停时输出流本来就是停的（`stream.pause_stream()`），插拔耳机 /
             * 连上蓝牙只是把「下次从哪个口出声」换了。这时候直接 resume，
             * 系统会按当前输出口把流拉起来——重建反而要重配音频会话，
             * iOS 会因此回一条「会话被打断」：Begans 那条路把刚起来的播放
             * 又停掉，前端判定 resume 死了 → 重新加载 → 再重建……用户看到的
             * 就是「点播放又自动暂停，反反复复」（2026-12-06 实报：暂停时连上
             * 蓝牙，「山风山风等等我」点了好几次都这样）。
             *
             * 只有「**正在播** + 输出口变了」才需要重建（那时旧流确实还在跑，
             * 但声音被改道 / 硬件参数对不上）。
             */
            let playing = self.shared.playing.load(Ordering::SeqCst);
            if interrupted || (flapped && playing) {
                let at = {
                    let (p, _) = *self.shared.played.lock().unwrap_or_else(|e| e.into_inner());
                    p
                };
                log_line(&format!(
                    "resume -> rebuild stream (interrupted={interrupted} route_flapped={flapped}) at={at:.1}"
                ));
                /*
                 * 先把「正在重建」的窗口打开，再动音频会话：
                 * `ensure_session_hard` 这一下本身就可能引来中断。
                 */
                self.shared.rebuild_at.store(now_ms(), Ordering::SeqCst);
                /* 会话可能已经是「active 但没声」的状态：强制再要一次 */
                let ticket = self.shared.recovery_ticket();
                crate::smtc::ensure_session_hard();
                let _ = self.tx.send(Cmd::RebuildStream { ticket, start_at: at, cause: RebuildCause::Manual });
                return has;
            }
            /*
             * 暂停久了（熄屏 / 切到别的 App）iOS 会把我们的音频会话收回去。
             * `sink.play()` 自己不报错，但音频单元要重新起来——那一下就是
             * 用户听到的「点播放先卡一下才出声」。resume 之前把会话要回来，
             * 已经在播时这次调用是幂等的。
             */
            crate::smtc::ensure_session();
            let _ = self.tx.send(Cmd::Resume);
        }
        has
    }

    /// 带代号的恢复播放：已经被后来的暂停/换歌顶掉的旧 resume 直接丢弃。
    ///
    /// 事故日志里前端拿到 `pause(idx=29)` 之后仍有迟到的命令，旧实现不校验代号，
    /// 一条旧 resume 就能把 `want_play` 重新拉起来（和 `Cmd::Play` 的迟到问题同源）。
    /// 被丢弃时返回当前的 `has_sink`（别让前端误以为播放器没了去重新加载）。
    pub fn resume_with_epoch(&self, epoch: u64, why: &str) -> bool {
        if epoch_stale(&self.shared, epoch) {
            log_line(&format!(
                "resume skipped ep={epoch} < latest={} why={why}",
                self.shared.latest_epoch.load(Ordering::SeqCst)
            ));
            return self.shared.has_sink.load(Ordering::SeqCst);
        }
        if epoch > 0 {
            self.shared.latest_epoch.fetch_max(epoch, Ordering::SeqCst);
        }
        self.resume()
    }

    pub fn stop(&self) {
        self.shared.want_play.store(false, Ordering::SeqCst);
        self.shared.cancel_recovery();
        crate::smtc::clear_route_intent();
        /* 用户停止：待播目标与在飞取链当场作废，别等音频线程排队 */
        clear_pending_fields(&self.shared);
        reset_relay_targets(&self.shared, true);
        let _ = self.tx.send(Cmd::Stop);
    }
    pub fn seek(&self, secs: f64) {
        // 在**下发之前**置位：命令还在通道里排队的那段时间里，位置同样不可信
        self.shared.seeking.store(true, Ordering::SeqCst);
        let _ = self.tx.send(Cmd::Seek(secs));
    }
    /// 音效参数：直接写原子量，音频线程下一批采样就会用上（不用重载当前曲目）
    pub fn set_fx(&self, bands: [f32; 5], pre: f32, balance: f32, space: u32) {
        let p = &self.shared.fx;
        for i in 0..5 {
            p.bands[i].store(bands[i].clamp(-12.0, 12.0).to_bits(), Ordering::Relaxed);
        }
        p.pre.store(pre.clamp(-12.0, 12.0).to_bits(), Ordering::Relaxed);
        p.balance
            .store(balance.clamp(-1.0, 1.0).to_bits(), Ordering::Relaxed);
        p.space.store(space.min(4), Ordering::Relaxed);
    }

    pub fn set_volume(&self, v: f32) {
        let _ = self.tx.send(Cmd::SetVolume(v));
    }

    /// 当前频谱（40 个频段，0..1）
    pub fn spectrum(&self) -> Vec<f32> {
        self.shared.spectrum.snapshot()
    }

    /// 只读一次「在播 + 当前位置」。
    ///
    /// 给锁屏歌词那条线程用：`snapshot()` 会把 `ended` 这类一次性标记读走，
    /// 后台线程抢着读就等于把「曲终」这条消息吞掉，前端永远等不到——
    /// 所以这里走单独一份不消费标记的入口。
    pub fn playing_and_pos(&self) -> (bool, f64) {
        (
            self.shared.playing.load(Ordering::SeqCst),
            current_position(&self.shared),
        )
    }

    /// 「下标 / 在播 / 位置 / 时长」——同样**不消费**任何一次性标记。
    ///
    /// 状态对账线程每 700ms 读一次，用 `snapshot()` 会把 `ended`
    /// 在半路吃掉：前端那条「曲终 → 换下一首」就再也不会触发了。
    pub fn state_lite(&self) -> (i64, bool, f64, f64) {
        (
            self.shared.index.load(Ordering::SeqCst) as i64,
            self.shared.playing.load(Ordering::SeqCst),
            current_position(&self.shared),
            *self.shared.duration.lock().unwrap_or_else(|e| e.into_inner()),
        )
    }

    /// 卡片/锁屏当前对应的队列下标。
    ///
    /// 正常取引擎下标；但 relay 全失败停在一首自愈目标上时，引擎还停在旧歌
    /// （`state_lite().0` 保留旧值，心跳靠它判断引擎是否换歌），此时卡片、
    /// `relayed`、`relay_target` 已经统一到目标曲，封面补推校验必须认这一首。
    pub fn card_index(&self) -> i64 {
        let r = self.shared.relayed.load(Ordering::SeqCst);
        if r >= 0 {
            r
        } else {
            self.shared.index.load(Ordering::SeqCst) as i64
        }
    }

    /// 原生手里有没有一首「已经加载好的歌」。
    ///
    /// 给画中画 / 托盘的播放键判断用（同样不能走 `snapshot()`，见 `state_lite`）。
    pub fn has_track(&self) -> bool {
        self.shared
            .track
            .lock()
            .ok()
            .and_then(|t| t.clone())
            .map(|t| !t.is_empty())
            .unwrap_or(false)
    }

    /*
     * `snapshot`（排空）与 `peek`（只看不动）必须分开。
     *
     * `ended` / `error` 是**一次性**字段（读一次就清），而读快照的入口有六个：
     * 250ms 广播泵（唯一真正处理这两个字段的）、`player_state` 命令（前端 2s
     * 看门狗 + 恢复/可见性/歌词探针都在轮询它）、托盘 tray_state / playpause /
     * volup、SMTC。以前全走同一个 `snapshot()`——看门狗只要赶在广播泵的下一拍
     * 之前轮询一次（2s 对 250ms ≈ 每次曲终 12.5% 概率），曲终标志就被**偷走**
     * 且无人处理：歌放完、谁都不接，用户看到的就是「播完一首自己停了」
     * （2026-11-29 桌面日志铁证：end idx=17 后无任何 load，队列明明还有 24 首）。
     *
     * 规矩：**只有广播泵消费一次性字段**，其余一律 `peek()`。
     */
    pub fn snapshot(&self) -> PlayerSnapshot {
        self.snapshot_with(true)
    }

    /// 只看不动：`ended` / `error` 原样保留，等广播泵来消费。
    pub fn peek(&self) -> PlayerSnapshot {
        self.snapshot_with(false)
    }

    fn snapshot_with(&self, drain: bool) -> PlayerSnapshot {
        let sh = &self.shared;
        let remote = sh.remote.load(Ordering::SeqCst);
        let track = sh.track.lock().unwrap_or_else(|e| e.into_inner()).clone();
        // 在线曲目的「已缓冲」秒数：字节前沿 / 总字节 × 时长。
        // total 未知或本地曲目时恒为 0，前端不画第二层。
        let total = sh.buf_total.load(Ordering::Relaxed);
        let fetched = sh.buf_fetched.lock().unwrap_or_else(|e| e.into_inner()).load(Ordering::Relaxed).min(total);
        let dur = *sh.duration.lock().unwrap_or_else(|e| e.into_inner());
        let buffered = if remote && total > 0 && dur > 0.0 {
            (fetched as f64 / total as f64 * dur).clamp(0.0, dur)
        } else {
            0.0
        };
        /* 定时关闭：真值在 `sleep` 模块，这里只负责带出去（前端面板显示剩余） */
        let (sleep, sleep_track) = crate::sleep::state();
        PlayerSnapshot {
            playing: sh.playing.load(Ordering::SeqCst),
            position: current_position(sh),
            duration: dur,
            volume: *sh.volume.lock().unwrap_or_else(|e| e.into_inner()) as f64,
            // 前端用 trackPath 反查本地曲目：在线曲目必须留空，否则会匹配不到、把队列当成空的
            track_path: if remote { None } else { track.clone() },
            track_url: if remote { track } else { None },
            index: sh.index.load(Ordering::SeqCst) as i64,
            end_reason: sh.sleep_stopped.load(Ordering::SeqCst).then_some("sleep"),
            ended: if drain { sh.ended.swap(false, Ordering::SeqCst) } else { sh.ended.load(Ordering::SeqCst) },
            auto: sh.auto.load(Ordering::SeqCst),
            seeking: sh.seeking.load(Ordering::SeqCst),
            error: if drain {
                sh.error.lock().unwrap_or_else(|e| e.into_inner()).take()
            } else {
                sh.error.lock().unwrap_or_else(|e| e.into_inner()).clone()
            },
            buffered,
            pf: sh.prefetch.lock().map(|q| q.len()).unwrap_or(0),
            relayed: sh.relayed.load(Ordering::SeqCst),
            sleep,
            sleep_track,
            rebuilding: sh.rebuilding.load(Ordering::SeqCst),
            want: sh.want_play.load(Ordering::SeqCst),
            pending: match sh.pending_target.load(Ordering::SeqCst) {
                usize::MAX => -1,
                i => i as i64,
            },
        }
    }
}

/// 给其他模块用的日志入口（音源宿主跑在别的线程，不该直接 println）
pub fn log(line: &str) {
    log_line(line);
}

/// 按预告顺序取下一首。单曲循环的起点始终等于当前下标，允许重复。
fn take_next_prefetch(sh: &Shared) -> Option<PrefetchItem> {
    let cur = sh.index.load(Ordering::SeqCst);
    let mut q = sh.prefetch.lock().ok()?;
    let base = sh.pf_base.load(Ordering::SeqCst);
    // 手动切到预告中的某首时，按预告顺序消费到这首。随机播放的下一首下标可能更小。
    if base != cur && base != usize::MAX {
        // 不同歌单可能复用同一下标，只沿用与播放器实际来源一致的预告表。
        let track = sh.track.lock().unwrap_or_else(|e| e.into_inner());
        let remote = sh.remote.load(Ordering::SeqCst);
        let pos = q.iter().position(|item| {
            let source = if remote { &item.url } else { &item.path };
            item.index == cur && source.is_some() && source == &*track
        });
        if let Some(pos) = pos {
            q.drain(..=pos);
            sh.pf_base.store(cur, Ordering::SeqCst);
        } else {
            q.clear();
            sh.pf_base.store(usize::MAX, Ordering::SeqCst);
            return None;
        }
    }
    // 过期直链不交给播放器。
    while let Some(item) = q.pop_front() {
        /* 吃掉一项之后，这张表的「起点」就跟着往前挪一首 */
        sh.pf_base.store(item.index, Ordering::SeqCst);
        if item.fresh() {
            return Some(item);
        }
        log_line(&format!(
            "pf 过期 idx={} \"{}\" -> 现场取链",
            item.index, item.title
        ));
    }
    None
}

/// 队列顺序里的「下一首」。
///
/// 约定（前端照此递过来）：`items` 按**播放顺序**排，第一项是当前这首。
/// 当前下标不在表里（比如队列刚换、前端还没对齐）时，取第一项当下一首。
fn next_chain_item(
    chain: &crate::srchost::ChainPayload,
    cur: usize,
) -> Option<crate::srchost::ChainItem> {
    match chain.items.iter().position(|i| i.index == cur) {
        /*
         * 走到窗口末尾：队列本身是循环的（`advance` 三个模式都回绕），
         * 所以回到窗口第一项接着放。
         *
         * 没有这一步，后台就只有一个周期的续航：60 首 ≈ 4 小时，或者
         * 一个 20 首的歌单 ≈ 一个半小时，放完就静音——这正是用户说的
         * 「四个小时还是会停」。
         */
        Some(p) => chain.items.get(p + 1).cloned().or_else(|| {
            if chain.looping {
                chain.items.first().cloned()
            } else {
                None
            }
        }),
        None => chain.items.first().cloned(),
    }
}

/// 队列顺序里的「上一首」（锁屏 / 控制中心按 ⏮ 用）。
///
/// 与 [`next_chain_item`] 完全对称：走到窗口开头时，循环队列回到末项；
/// 当前下标不在表里（队列刚换）时，取第一项——和 `next` 保持一致，
/// 别让同一种状态在前后两个方向上有两种解释。
fn prev_chain_item(
    chain: &crate::srchost::ChainPayload,
    cur: usize,
) -> Option<crate::srchost::ChainItem> {
    match chain.items.iter().position(|i| i.index == cur) {
        Some(0) => {
            if chain.looping {
                chain.items.last().cloned()
            } else {
                None
            }
        }
        Some(p) => chain.items.get(p - 1).cloned(),
        None => chain.items.first().cloned(),
    }
}

/// 沿队列走的方向。`relay` 那一套取链 / 探活 / 跳过 / 重试的逻辑两个方向共用，
/// 只有「从哪儿拿下一项」这一步不同。
#[derive(Clone, Copy, PartialEq, Eq)]
enum Dir {
    Next,
    Prev,
}

/// 记一份「这首的地址」。只留最近 [`RECENT_SRC_MAX`] 首，够上一曲切回来即可。
fn remember_src(sh: &Shared, index: usize, src: TrackSrc) {
    if let Ok(mut v) = sh.recent_src.lock() {
        v.retain(|(i, _)| *i != index);
        v.push((index, src));
        let n = v.len();
        if n > RECENT_SRC_MAX {
            v.drain(0..n - RECENT_SRC_MAX);
        }
    }
}

const RECENT_SRC_MAX: usize = 12;

/// 手里现成的音源：预告表里这首（已取好的直链）或最近刚播过的同一首。
///
/// 锁屏点「下一首」时，预告表通常已经把接下来几首的直链递过来了；「上一首」
/// 则是刚刚还在响的那首，地址记在 `recent_src` 里。两条都用现成的，
/// 不必再走一次 1~9 秒的现场取链——用户点下去就能听到切换，不会以为没点中
/// （2026-12-06 实报：锁屏上一曲/下一曲延时高，像没点成功）。
fn ready_src(sh: &Shared, index: usize) -> Option<(TrackSrc, f64)> {
    /* 预告表：把同下标那一项取走（别的还留给曲终/后续 next 用） */
    if let Ok(mut q) = sh.prefetch.lock() {
        if let Some(pos) = q.iter().position(|p| p.index == index) {
            let it = q[pos].clone();
            /*
             * 地址过期了就当表里没有这一首：**别拿它去撞 403**。
             * 撞上去的结果是「整首跳过」（2026-12-09 连跳五首），
             * 而退回现场取链只是多等一两秒，听的还是同一首歌。
             */
            if !it.fresh() {
                q.remove(pos);
                log_line(&format!(
                    "pf 过期 idx={index} \"{}\" -> 现场取链",
                    it.title
                ));
                return None;
            }
            let src = match (&it.url, &it.path) {
                (Some(u), _) if !u.is_empty() => Some(TrackSrc::Url(u.clone())),
                (_, Some(p)) if !p.is_empty() && std::path::Path::new(p).is_file() => {
                    Some(TrackSrc::File(p.clone()))
                }
                _ => None,
            };
            if let Some(s) = src {
                // 锁屏手动切到表内的歌也算消费，后续预取从新曲目起算。
                q.drain(..=pos);
                sh.pf_base.store(index, Ordering::SeqCst);
                return Some((s, it.duration));
            }
        }
    }
    /* 最近播过的同一首（典型是「上一曲」）：地址还是热的 */
    if let Ok(v) = sh.recent_src.lock() {
        if let Some((_, s)) = v.iter().rev().find(|(i, _)| *i == index) {
            let ok = match s {
                TrackSrc::File(p) => std::path::Path::new(p).is_file(),
                TrackSrc::Url(u) => !u.is_empty(),
            };
            if ok {
                return Some((s.clone(), 0.0));
            }
        }
    }
    None
}

/// 「这首真的出声了」——记一条播放历史。
///
/// 为什么不靠前端：iOS 后台把 WebView 冻住之后，`PlayerProvider` 里那条
/// 「`snapshot.playing` 变了就 `recordHistory`」的 effect 根本不会跑
/// （2026-12-09 的日志里 JS trace 断 39 分钟，原生 `pos=` 一秒没断）。
/// 用户看到的是「后台放了一路，历史里一首没有」。
///
/// 这里只往 `history-pending.jsonl` 追加一行，前端醒来时取走并合并
/// （见 `crate::history` 头部）。**放线程里做**：这条在音频线程上跑，
/// 查原料链要拿锁、写文件要 I/O，都不能挡着出声。
fn note_history(sh: &Arc<Shared>, index: usize) {
    let sh = sh.clone();
    std::thread::spawn(move || {
        let hit = sh
            .chain
            .lock()
            .ok()
            .and_then(|c| c.items.iter().find(|i| i.index == index).cloned());
        let Some(it) = hit else { return };
        /* `online:wy:123456` → `wy`；本地曲目没有 platform，留空 */
        let source = it
            .id
            .strip_prefix("online:")
            .and_then(|r| r.split(':').next())
            .unwrap_or("");
        crate::history::note_start(
            &it.id,
            &it.title,
            &it.artist,
            &it.album,
            it.duration,
            &it.cover,
            source,
        );
    });
}

/// 系统媒体卡片（锁屏 / 控制中心）换到这一首。
///
/// `card_for` 是**原生自己接歌**的唯一收口（直链表接上的、现场取链接上的都走这里），
/// 而那一刻后台 JS 冻着，前端那条 `smtc_update` 不会发生——不在这里推，锁屏卡
/// 就停在上一首。
fn card_for(item: &crate::srchost::ChainItem) {
    card_for_parts(
        item.id.clone(),
        item.title.clone(),
        item.artist.clone(),
        item.album.clone(),
        item.cover.clone(),
        item.duration,
        item.index,
        /* 换歌：卡上进度归零（否则会带着上一首的位置，见用户 2026-12-05 反馈） */
        0.0,
        fav_of(&item.title, &item.artist, item.fav),
    );
}

/// 这首歌收没收藏：先问小抄本（前端最近一次推的真实值），没有才用表里带来的。
///
/// 系统那颗 ♡ 是原生写的（`likeCommand.isActive`），原生自己接歌时如果一律填
/// 「没收藏」，用户在 App 里收藏过的歌会被抹成空心——切歌再切回来，收藏态就没了
/// （2026-12-05 实报）。抄本见 `smtc::fav_memo`。
fn fav_of(title: &str, artist: &str, fallback: bool) -> bool {
    crate::smtc::fav_memo(title, artist).unwrap_or(fallback)
}

/// 同 [`card_for`]，但元信息是零散字段（预告表和原料链是两个结构体）。
///
/// `position` = 卡上要摆的已播秒数。换歌一律传 0；只有「整轮取链全废、卡片
/// 要退回实际在播的那首」才传引擎真值——那时候歌根本没换，写 0 等于把进度条
/// 抹掉（见 `relay_fail`）。
fn card_for_parts(
    id: String,
    title: String,
    artist: String,
    album: String,
    cover: String,
    dur: f64,
    index: usize,
    position: f64,
    fav: bool,
) {
    let Some(app) = APP.get().cloned() else { return };
    let idx = index as i64;
    /*
     * **放后台线程**：这一行在音频线程上跑，读封面 / 建字典都可能堵住它。
     */
    std::thread::spawn(move || {
        /*
         * 播放态**照实取**，不要写死 true。
         *
         * 用户暂停着切歌时（点队列里另一首但不播），以前这里推的是「在播」，
         * 系统卡/灵动岛于是画着暂停键旁边一个「正在播放」——就是用户说的
         * 「灵动岛的播放暂停状态和歌曲不对应」。取当前真值最稳：换歌开始播时
         * 它本来就是 true，暂停切歌时就是 false。
         */
        let playing = {
            use tauri::Manager;
            app.try_state::<Player>().map(|p| p.state_lite().1).unwrap_or(true)
        };
        crate::append_log(
            &app,
            &format!("card idx={idx} \"{title}\" pos={position:.1} playing={playing}"),
        );
        /*
         * **先把卡摆正（歌名 + 进度），再去补封面。**
         *
         * 用户 2026-12-05：锁屏点下一首，系统播放条上的进度条不会立马归零。
         * 以前这里先 `coverart::resolve`（只有网址时要下载，一两秒，弱网更久）
         * 再 update —— 那几秒里卡上还是上一首的进度；现在 update 先跑（`artwork`
         * 走同步缓存，没命中就占位图，见 `apply_inner`），封面下好再补一次。
         */
        /*
         * **换歌先把词对到这一首上，再摆卡。**
         *
         * `apply_inner` 是拿 `LYRICS` 里那份时间表、按这次的秒数取当前句的。
         * 表没换，卡上第一行就还是上一首的词——用户 2026-12-05 的截图正是
         * 这样：第二行《鬼话连篇 - 小梁的》，第一行还是上一首的歌词。
         *
         * 前台切歌有前端「先推空表、再推新表」兜着；锁屏自动接歌走的是这条
         * 原生路，前端 JS 冻着，没人补，表就一直停在上一首。
         *
         * 顺序不能反：先 update 再 bind，第一秒的卡一定是错的。
         */
        let need_lyrics = crate::ios_media::bind_lyrics(&title, &artist, &id);
        crate::smtc::update(
            &app,
            title.clone(),
            artist.clone(),
            album.clone(),
            playing,
            cover.clone(),
            position,
            dur,
            fav,
        );
        /*
         * 手上没词就去拉一份（只 iPhone 会真跑）。
         *
         * 放在 update 之后、`resolve` 之前：`resolve` 那段有 `return`，
         * 放后面会被「没有封面」这条早退挡掉。
         */
        if !need_lyrics {
            crate::ios_media::spawn_fetch_lyrics(
                title.clone(),
                artist.clone(),
                dur,
                id.clone(),
            );
        }
        let art = crate::coverart::resolve(&cover);
        let Some(a) = art else { return };
        /*
         * 补封面用的是**显式推送**（元信息代数 +1）。要是这期间用户又切了歌，
         * 这一推就会把新歌的名字盖回旧的——所以先看引擎还在不在这一首上。
         */
        use tauri::Manager;
        let Some(p) = app.try_state::<Player>() else { return };
        let l = p.state_lite();
        /* 终态自愈时引擎 `index` 还是旧歌、`relayed` 指向卡片目标：两边都认 */
        if l.0 != idx && p.card_index() != idx {
            return;
        }
        crate::append_log(&app, &format!("card idx={idx} art=ok"));
        /* 收藏态跟上面那次一样（`fav`）：补封面是同一首歌的第二次推送，
           这里再填一次「没收藏」就会把心又抹空一次。 */
        crate::smtc::update(
            &app,
            title,
            artist,
            album,
            l.1,
            a.path,
            if l.2 > 0.0 { l.2 } else { position },
            if l.3 > 0.0 { l.3 } else { dur },
            fav,
        );
    });
}

/// 「这一轮失败是网络问题，不是这首歌没有」。
///
/// 只用来决定**要不要继续往后跳**：断网时往后跳等于白扔歌，歌真的没有时
/// 停在原地才是错。两者的区别只有一个——源到底有没有「明确答过」：
///
/// · `空地址` / `未找到可播链接` / `未声明支持` = 源答了「我这没有这首歌」
///   → 不是断网，该跳过这一首接着放下一首；
/// · 其余带网络字样的（超时 / DNS / Socket / 连接失败）、或者全部在冷却
///   → 断网，别动歌单。
///
/// 判据和 `srchost::net_like` 共用同一把尺子（那边用它算熔断）。
fn relay_net_fail(err: &str) -> bool {
    if err.contains("空地址")
        || err.contains("未找到可播链接")
        || err.contains("未声明支持")
        || err.contains("试听片段")
    {
        return false;
    }
    crate::srchost::net_like(err) || err.contains("冷却中")
}

/// 曲终/断流那一刻，界面与锁屏卡应该停在哪儿。
///
/// 真曲终 → 钉在时长（dur）；短曲终（流被掐断，pos 离结尾还差 15 秒以上）→
/// 必须钉在断点 pos。写成 dur 会让进度条瞬间到末尾，还会触发前端
/// `silent-end`（暂停 + 贴末尾 4 秒）自动切下一首。
fn end_resting_pos(short: bool, pos: f64, dur: f64) -> f64 {
    if short {
        pos
    } else {
        dur
    }
}

/// 这一轮错误串里，有没有哪个源给了**确定性结论**「这首歌没货」。
///
/// 与「超时 / DNS / 连接」不同——那些是「没答上来」，这个是「答了：没有」。
/// 判定细节见 `judge_net_storm`。
fn hard_no_answer(err: &str) -> bool {
    err.contains("未找到可播链接")
        || err.contains("没有返回播放地址")
        || err.contains("接口没有返回播放地址")
        || err.contains("没有找到歌名、歌手和版本一致的备用歌曲")
        || err.contains("HTTP 410")
        || err.contains("返回了空地址")
}

/// 「轻量源说没货，但聚合源同时超时 / 断网 / 还在冷却」的混合失败。
///
/// 2026-12-21 实锤：轻量音源对酷狗歌稳定秒答 `HTTP 410 / 没有返回地址`，
/// 星海（当时后台 Runtime 里的 `tokenPromise` 卡死）、星澜、杰翔全报
/// `取链超时`。按旧逻辑只要串里有硬结论就算「歌没有」，于是一首歌接一首地
/// 往后跳 18 首。可聚合源根本没答上来——它可能只是这一刻取链通道坏了，
/// 不能当成「所有源都确认没货」。
///
/// 只有**纯硬结论**（整串里没有任何网络/超时/冷却字样）才算确定没货；
/// 混合失败应停在当前这首重试/换源，等聚合源恢复，避免吃歌单。
fn uncertain_no_answer(err: &str) -> bool {
    hard_no_answer(err) && (crate::srchost::net_like(err) || err.contains("冷却中"))
}

/// 「取链失败 → 要不要按断网处理（停在原地等网，不往后跳）」的判据。
///
/// 纯函数方便单测。三个证据：
/// · `storm_recent` = 设备级信号（`srchost::net_storm_recent`，已被「最近有
///   HTTP 应答完成」一票否决——死域名刷 DNS 失败不再算数）；
/// · `net_alive` = 最近 30s 有任意 HTTP 请求拿到过完整应答
///   （`srchost::net_alive_recent`，4xx 也算——能应答就证明网是通的）；
/// · `hard` = 错误串里有源**明确答了「这首歌没货」**（`hard_no_answer`）。
///
/// * **硬结论 + 网络活着 → 歌没有，跳过这一首。**
///   2026-12-17 09:57 实锤（停歌 24 分钟的元凶）：《同床知己 (幸福版)》轻量
///   音源**秒答**「HTTP 410 / 没有返回播放地址 / 没有备用歌曲」（酷狗酷我
///   服务器都正常应答了 = 网是通的），星海/杰翔两个半死源却每次拖满预算报
///   「取链超时」，死域名 yy.zddyr.top 一直刷 DNS 失败把断网信号顶在窗口里
///   ——batch23 的「取链超时一律停原地」被这两个噪音劫持，同一首死歌原地
///   重试 37 次，把整个歌单堵死。反过来，真断网时一条 HTTP 应答都不会有
///   （net_alive=false），硬结论不算数，照旧停在原地。
/// * **「取链超时」且没有硬结论 → 只有 `net_alive=false` 才停原地。**
///   2026-12-16 13:18 实锤：三聚合源 9s 预算内被 `pump` 强制收尾（修好上报后
///   报「取链超时」），没有任何源答过「没货」——真断网时就是等重试。
///   但 2026-12-18 同一形状发生在**网活着**时（前台 1 秒出链）：那是脚本/域名
///   慢或挂了，不是断网；再按断网处理就会原地钉死一首歌（四脚本全超时 →
///   停在原地不往后跳，永远不换源）。所以 `net_alive=true` 时这条不成立，
///   交给 `relay_fail` 换源 / 往后接。
/// * 设备级信号 + 「超时」或网络词 → 同样要 `net_alive=false`（活网时死域名
///   刷 DNS 是噪音，不能把「歌没有」带成「网断了」）。
/// * 纯网络词 + 连 3 首没出声 → 断网（12-09 老判据兜底，同样只在 `!net_alive`）。
fn judge_net_storm(streak: usize, err: &str, storm_recent: bool, net_alive: bool) -> bool {
    /*
     * 全部音源都还在冷却（`srchost` 节流后快速返回）：这是明确的「等源」，
     * 哪怕刚才有别的接口回了个 4xx（net_alive）也不能当成「歌没有」去往后跳。
     */
    if err.contains("全部冷却中") {
        return true;
    }
    let hard = hard_no_answer(err);
    if net_alive && hard {
        return false;
    }
    /*
     * **网活着时的纯超时不是断网。**
     *
     * 2026-12-18 日志：relay 对 idx=20 的四个脚本全是「取链超时」，
     * `judge_net_storm` 的 `取链超时 && !hard` 分支不看 `net_alive`，
     * 直接判成断网 → 停在原地只重试同一首、永不换源/跳下一首；可同一时刻
     * 网是通的（前台 30 秒后同一首 1 秒出链）。这类超时是某个脚本/域名慢或
     * 挂了，应该**换源 / 往后接**，不该把整条队列钉死在一首上。
     * 只有 `net_alive=false`（最近 30 秒一条完整 HTTP 应答都没有）才算真断网。
     */
    if net_alive && err.contains("取链超时") {
        return false;
    }
    if err.contains("取链超时") && !hard {
        return true;
    }
    /*
     * 设备级断网信号 / 连 3 首失败这两条老判据同样要服从 `net_alive`：
     * 活网时死域名刷 DNS 失败（`yy.zddyr.top`）或个别域名超时是噪音，
     * 不该让「歌没有」被判成「网断了」。
     */
    if !net_alive && storm_recent && (err.contains("超时") || relay_net_fail(err)) {
        return true;
    }
    streak >= NET_STREAK_MAX && relay_net_fail(err) && !net_alive
}

/// 取链失败后最多往后跳几首再试（连跳三首都废，就当这轮真没得放了）
const RELAY_SKIP_MAX: usize = 3;
/// 连着几首没出声就按「断网」处理：不再往后跳，停在原地等网。
///
/// 三首是权衡：一首两首还可能是「这两首恰好没资源」，三首连着废基本就是网的问题。
/// 到了这条线还继续跳，后台没人看着，整张歌单会被一路吃空。
const NET_STREAK_MAX: usize = 3;
/// 「用户已经在等」那条路（锁屏切歌 / 曲终接歌 / 换源重取）的**音质封顶**。
///
/// 以前封在 `320k`，理由是把 9 秒预算留给「能最快出声音的档」。但 2026-12-10
/// 的日志把这条否掉了：坏女孩、红装、友情出演连续三首后台全败，失败串清一色是
/// 「音质 128k 返回了空地址」；而用户回到前台点同一首，**同一个聚合源用 flac
/// 一秒就出链了**（`pick idx=78 <- 杰翔聚合音源 q=flac req=master`）。
/// 也就是说：源在 320k/128k 上本来就没货，唯一有货的 flac 被我们自己封掉了——
/// 越"保守"越放不出来，最后还背着一身「这首歌放不了」的骂名跳过一整首。
///
/// 封到 `flac` 而不是「不封」：母带 / 24bit / atmos 这些确实常年没货，
/// 留在梯子里只会白等；flac 是绝大多数平台真能给的最高档。
/// 降档（flac → 320k → 128k）仍然保留，`quality_ladder` 会按剩余预算均分。
const LIVE_CAP: &str = "flac";
/// 前端「重新开始计数」之后的宽限窗（见 `Shared::epoch_reset_at`）。
///
/// 之所以还要留窗，是因为 Adapter 的两条命令没有顺序保证：页面重载后前端立刻
/// 发 `player_epoch_reset`，同时队列恢复那条路可能先发 `play`。窗口内一律不比较，
/// 代价只是「重载后头 4 秒内一次迟到的旧请求也可能被执行」——旧前端已经死了，
/// 不会真有迟到的请求。
const EPOCH_RESET_GRACE_MS: u64 = 4_000;

/// 把一次暂停的「意图」写进共享状态（2026-12-21 长停根因修复）。
///
/// · `hold=true`：用户主动暂停（界面按钮 / 锁屏暂停 / 定时关闭）。
///   写 `pause_at`（延时兜底与自愈线程据此收手），清掉等网/卡顿标记与
///   `relay_waiting`，并停掉 iOS 静默保活。
/// · `hold=false`：让路（来电 / 别的 App 抢音频）。只把 `want_play` 放下，
///   让后台状态式保活别再去抢对方的会话；**不写 `pause_at`**（用户没按暂停），
///   **不清 `relay_waiting`**（后台等源的自愈还要继续），也不动 `hold_until`。
fn apply_pause_intent(sh: &Shared, hold: bool) {
    sh.want_play.store(false, Ordering::SeqCst);
    if !hold {
        /*
         * 让路（来电 / 别的 App 抢音频）：用户并没有说「别放了」。
         * pending / relay_waiting / pause_at 一律保留，只是 `want_play=false`
         * 让后台 pending 接管与状态式保活都暂停——不抢回焦点；系统还回
         * 音频后 `Cmd::Resume` / `RearmRelayHold` 会把想要播放的意图接回来。
         */
        return;
    }
    /* 用户明确按了暂停：前端交来的待播目标作废，在飞的取链也一并停手 */
    clear_pending_fields(sh);
    sh.load_gen.fetch_add(1, Ordering::SeqCst);
    sh.relay_waiting.store(false, Ordering::SeqCst);
    /*
     * 用户主动暂停 ≠ 断网等待：快照里的「断网等待」标当场清掉。
     * 不清的话 restore 会把「我按了暂停」误解成「我在等网」，
     * 打开 App 自己就播起来（2026-12-06 用户明令：卡上不可有
     * 「正在播放」的假象，自动续播同样只许服务真正的等网时刻）。
     */
    crate::resume::mark_net_wait(false);
    crate::resume::mark_stalled(false);
    /*
     * 用户明确按了暂停：曲终那套「静默保活」立刻作废。
     * 不然 240 秒之后主循环会把 `ended` 立起来，前端一看
     * 「上一首放完了」就自己接下一首——用户刚说了别放。
     */
    #[cfg(target_os = "ios")]
    sh.hold_until.store(0, Ordering::SeqCst);
    /* 用户明确说「停」：延时兜底线程看到这个就不许自己开播 */
    *sh.pause_at.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
}

/// 带代号的命令（pause / resume / halt）是不是已经被后来的操作顶掉了。
///
/// 判据必须和 `Cmd::Play` 里那段完全一致：只有带代号（> 0）、确实比 `latest_epoch`
/// 小、且不在「前端刚重载、epoch 从头数」的宽限窗内，才算迟到。
fn epoch_stale(sh: &Shared, epoch: u64) -> bool {
    if epoch == 0 {
        return false;
    }
    let latest = sh.latest_epoch.load(Ordering::SeqCst);
    let reset_at = sh.epoch_reset_at.load(Ordering::SeqCst);
    let just_reset =
        reset_at > 0 && now_ms().saturating_sub(reset_at) < EPOCH_RESET_GRACE_MS;
    epoch < latest && !just_reset
}
/// 断网/全源失效等待的最大自愈轮数。
///
/// 30 × 30s ≈ 15 分钟：地铁隧道、电梯、地下车库，或者音源站整体抽风一两轮，
/// 都足够等到恢复；期间每轮刷新 iOS 静默保活，不会停成暂停态。试满仍无源才
/// 明确收手，等回前台或系统 restore 再续。
const RELAY_NET_RETRY_MAX: usize = 30;
/// 自愈期间每轮间隔（秒）：断网 / 停在当前曲等源恢复时每 30 秒重试一次。
const RELAY_NET_RETRY_SECS: u64 = 30;
/// 自愈期间清空音源熔断冷却的最小间隔：给恢复的源重试机会，但不每轮重踩死源。
const HEALTH_CLEAR_GAP_MS: u64 = 60_000;
/// 后台待播目标（pending）两轮接管尝试之间的最小间隔。
///
/// 链还没推过来 / 音源宿主还没注入时 `relay_dir` 会立刻返回 false；音频线程
/// 150ms 一拍，不节流会每拍打一次日志、白烧 CPU，也看不清「到底等了多久」。
const PENDING_RETRY_GAP_MS: u64 = 1_500;

/// 清掉前端交来的待播目标（不影响 relay_target / 正在飞的 relay）。
fn clear_pending_fields(sh: &Shared) {
    sh.pending_target.store(usize::MAX, Ordering::SeqCst);
    sh.pending_epoch.store(0, Ordering::SeqCst);
    sh.pending_want.store(false, Ordering::SeqCst);
    sh.pending_at.store(0, Ordering::SeqCst);
    sh.pending_try_at.store(0, Ordering::SeqCst);
    if let Ok(mut g) = sh.pending_id.lock() {
        g.clear();
    }
}

/// 换队列时把「按旧下标算的」relay / pending 一并作废。
///
/// `bump_gen` = 让还在飞的 relay 取链线程回来时自己丢弃结果。
fn reset_relay_targets(sh: &Shared, bump_gen: bool) {
    sh.relay_target.store(usize::MAX, Ordering::SeqCst);
    sh.relay_cursor.store(usize::MAX, Ordering::SeqCst);
    sh.relay_rounds.store(0, Ordering::SeqCst);
    sh.relay_waiting.store(false, Ordering::SeqCst);
    sh.auto.store(-1, Ordering::SeqCst);
    sh.relayed.store(-1, Ordering::SeqCst);
    if bump_gen {
        sh.load_gen.fetch_add(1, Ordering::SeqCst);
    }
}

/// 两份原料链是不是「同一张队列的重复推送」。
///
/// 2026-12-25 事故里同一张 25 首的新链被推了两次（队列 effect 一次、切后台
/// 一次）。第二次若按「换队列」处理，会把刚被后台 pending 接管在飞的 relay
/// 一枪打死（`relay_target` 被清），音乐就永远加载不出来。
fn same_chain_items(a: &crate::srchost::ChainPayload, b: &crate::srchost::ChainPayload) -> bool {
    if a.items.len() != b.items.len() || a.looping != b.looping {
        return false;
    }
    a.items.iter().zip(b.items.iter()).all(|(x, y)| {
        x.index == y.index
            && x.id == y.id
            && x.platform == y.platform
            && x.title == y.title
            && x.artist == y.artist
    })
}

/// 新链里有没有待播目标那一项；带了 id 就一起核对，防换队列后同下标撞车。
fn chain_has_pending(
    items: &[crate::srchost::ChainItem],
    index: usize,
    id: &str,
) -> bool {
    if index == usize::MAX {
        return false;
    }
    items.iter().any(|it| {
        it.index == index && (id.is_empty() || it.id.is_empty() || it.id == id)
    })
}

/// 曲终兜底：直链表空了，**原生自己现场取链**接下一首。
///
/// 返回 true = 已经安排上了（同步放本地文件，或起了取链线程），调用方不要再置
/// `ended`；返回 false = 接不上（没有原料 / 没有宿主），退回老路等前端醒来。
fn relay_next(sh: &Arc<Shared>, tx: &Sender<Cmd>) -> bool {
    // 曲终时旧输出已停。不提前切卡，也不套用锁屏手动下一首的单次补试限制。
    relay_next_with_intent(sh, tx, false)
}

fn relay_next_with_intent(sh: &Arc<Shared>, tx: &Sender<Cmd>, manual: bool) -> bool {
    let ok = relay_dir(sh, tx, 0, Dir::Next, manual, false);
    if !ok {
        /* 没安排上：挂起目标作废，下一轮从引擎真实下标重新算 */
        sh.relay_target.store(usize::MAX, Ordering::SeqCst);
    }
    ok
}

/// 锁屏 / 控制中心按「上一曲」：同一条 relay 通道，方向反过来。
fn relay_prev(sh: &Arc<Shared>, tx: &Sender<Cmd>) -> bool {
    let ok = relay_dir(sh, tx, 0, Dir::Prev, true, false);
    if !ok {
        sh.relay_target.store(usize::MAX, Ordering::SeqCst);
    }
    ok
}

/// 原平台取链失败后的跨平台兜底：搜同名歌 → 换其它平台 raw 交音源宿主取链 → 探活。
///
/// `quality` 由调用方按 `LIVE_CAP` 封顶，避免跨平台搜到后又要母带/24bit 白等。
/// 返回可播直链与探活确认的时长（探不出时用搜索结果的时长）。
fn alt_resolve_playable(
    host: &crate::srchost::ScriptHost,
    scripts: &[crate::srchost::ChainSource],
    cookies: &std::collections::HashMap<String, String>,
    item: &crate::srchost::ChainItem,
    quality: &str,
    deny: &[String],
) -> Result<(String, f64), String> {
    let alt = crate::altsearch::resolve(
        host,
        scripts,
        cookies,
        &item.platform,
        &item.title,
        &item.artist,
        item.duration,
        quality,
        9_000,
        deny,
        |url| probe_full_track(url, item),
    )?;
    log_line(&format!(
        "跨平台兜底成功 idx={} {} -> {}", item.index, item.platform, alt.platform
    ));
    Ok((alt.url, alt.duration))
}

fn probe_full_track(url: &str, item: &crate::srchost::ChainItem) -> Result<f64, String> {
    match probe_audio_retry(url, 2, item) {
        Ok(p) if p.got >= 8 * 1024 && !looks_like_trial(&p, item.duration) => {
            Ok(p.duration)
        }
        Ok(p) => Err(format!("太短或试听 {}B", p.got)),
        Err(e) => Err(e),
    }
}

/// relay 取链成功后统一收尾：对齐 `auto/relayed`、换卡、通知引擎起播。
fn relay_play_ok(
    sh: &Arc<Shared>,
    tx: &Sender<Cmd>,
    item: &crate::srchost::ChainItem,
    url: String,
    dur: f64,
    note: &str,
) {
    sh.auto.store(-1, Ordering::SeqCst);
    sh.relayed.store(item.index as i64, Ordering::SeqCst);
    log_line(&format!(
        "relay -> idx={} \"{}\" ({note})",
        item.index, item.title
    ));
    crate::smtc::mark_pending(sh.index.load(Ordering::SeqCst));
    card_for(item);
    let _ = tx.send(Cmd::Play {
        src: TrackSrc::Url(url),
        index: item.index,
        duration_hint: dur,
        start_at: 0.0,
        autoplay: true,
        /* 后台 relay 现场取链接上：内部动作，不带代号 */
        epoch: 0,
        continuation: None,
    });
}

/// 探活 / 试听失败后、进 `relay_fail` 之前再试一次跨平台兜底；接上了直接起播并返回 true。
#[allow(clippy::too_many_arguments)]
fn relay_alt_after_probe(
    host: &crate::srchost::ScriptHost,
    scripts: &[crate::srchost::ChainSource],
    cookies: &std::collections::HashMap<String, String>,
    item: &crate::srchost::ChainItem,
    quality: &str,
    dead: &str,
    sh: &Arc<Shared>,
    tx: &Sender<Cmd>,
    gen: u64,
) -> bool {
    let deny = [dead.to_string()];
    match alt_resolve_playable(host, scripts, cookies, item, quality, &deny) {
        Ok((url, dur)) => {
            if sh.load_gen.load(Ordering::SeqCst) == gen {
                relay_play_ok(sh, tx, item, url, dur, "跨平台兜底");
            }
            true
        }
        Err(e) => {
            log_line(&format!("relay 跨平台兜底也失败 idx={} {e}", item.index));
            false
        }
    }
}

/// `announce` = 这一轮是**用户按的**上一曲/下一曲（不是曲终自动接）。
///
/// 用户按的那一下要「立刻换卡」给反馈；曲终自动接没人盯着，卡等真的接上再换，
/// 免得取链失败时卡在几个候选曲之间来回跳。
/// 这条链反复断在同一个位置：换一条链重来。
///
/// 2026-12-08 日志：一首歌在 7.1s / 7.7s / 8.4s 连断三次，每次都从断点续播，
/// 第三次才被认作曲终，接着 52 秒空档。同一个 URL 在同一个位置断，说明服务端
/// 那份文件本身是坏的（坏分段 / 试听截断），在它上面反复 seek 只是重复撞墙。
/// 重新问一次平台，拿到的往往就是另一台 CDN 的地址。
///
/// 拿不到就返回 false，调用方退回「同链续播」老办法，行为不会倒挂。
fn respawn_from_other_source(
    sh: &std::sync::Arc<Shared>,
    tx: &Sender<Cmd>,
    index: usize,
    at: f64,
    dur: f64,
) -> bool {
    let Some(host) = sh.host.get().cloned() else {
        return false;
    };
    let (item, scripts, cookies) = {
        let Ok(c) = sh.chain.lock() else { return false };
        let Some(it) = c.items.iter().find(|i| i.index == index).cloned() else {
            return false;
        };
        (it, c.scripts.clone(), c.cookies.clone())
    };
    if scripts.is_empty() {
        return false;
    }
    let Some(raw) = raw_for(&item) else {
        return false;
    };
    let sh2 = sh.clone();
    let tx2 = tx.clone();
    let ticket = sh.recovery_ticket();
    let gen = ticket.load;
    log_line(&format!(
        "end short idx={index} pos={at:.2}/{dur:.2} -> 换一条链重取"
    ));
    std::thread::spawn(move || {
        /* 现场要出声，按 320k 保「有声」；用户设的高音质留给预取 */
        let q = crate::srchost::cap_quality(&item.quality, LIVE_CAP);
        let r = host.resolve(&scripts, &item.platform, &q, &raw, &cookies, 9_000);
        /* 期间用户自己点了别的歌：这次结果作废，绝不能把新歌顶掉 */
        if sh2.load_gen.load(Ordering::SeqCst) != gen {
            return;
        }
        match r {
            Ok(url) if !url.is_empty() => {
                log_line(&format!("end short idx={index} 换源成功，从 {at:.1}s 续上"));
                let _ = tx2.send(Cmd::Play {
                    src: TrackSrc::Url(url),
                    index,
                    duration_hint: dur,
                    start_at: at,
                    autoplay: true,
                    /* 内部动作：不带代号 */
                    epoch: 0,
                    continuation: Some(ticket),
                });
            }
            other => {
                let why = match other {
                    Ok(_) => "空地址".to_string(),
                    Err(e) => e,
                };
                log_line(&format!(
                    "end short idx={index} 原平台换源失败：{why} -> 跨平台兜底"
                ));
                if let Ok((alt_url, alt_dur)) =
                    alt_resolve_playable(&host, &scripts, &cookies, &item, &q, &[])
                {
                    if sh2.load_gen.load(Ordering::SeqCst) != gen {
                        return;
                    }
                    log_line(&format!("end short idx={index} 跨平台兜底成功，从 {at:.1}s 续上"));
                    let _ = tx2.send(Cmd::Play {
                        src: TrackSrc::Url(alt_url),
                        index,
                        duration_hint: if alt_dur > 0.0 { alt_dur } else { dur },
                        start_at: at,
                        autoplay: true,
                        epoch: 0,
                        continuation: Some(ticket),
                    });
                    return;
                }
                log_line(&format!(
                    "end short idx={index} 换源失败：{why} -> 用原链重开/接下一首"
                ));
                /*
                 * 以前这里只打一行日志就结束：调用方看到返回 true 以为已经安排上，
                 * 结果这一轮 `continue` 之后**永远没有新的 Play 进来**，播放器就静默
                 * 停在那里（源抽风时尤其常见）。换源失败必须有人收尾：
                 *   · 原链还在：从断点再试一次，再断就会走「连续 3 次认作曲终」进下一首；
                 *   · 原链已经没了：直接让 relay 接下一首。
                 */
                let fallback = sh2.cur_src.lock().ok().and_then(|g| g.clone());
                if let Some(src) = fallback {
                    let _ = tx2.send(Cmd::Play {
                        src,
                        index,
                        duration_hint: dur,
                        start_at: at,
                        autoplay: true,
                        epoch: 0,
                        continuation: Some(ticket),
                    });
                } else if !relay_next(&sh2, &tx2) {
                    sh2.ended.store(true, Ordering::SeqCst);
                    relay_retry_later(sh2.clone(), tx2.clone(), gen);
                }
            }
        }
    });
    true
}

/// 这条错误是不是「地址失效」而不是「这首歌没有」。
///
/// 403 / 401 / 410 是**平台在拒绝这条链**：签名过期、被别的 IP 用过、CDN 那边
/// 换了规则——同一首歌问第二次往往就是另一台机器上的地址。404 和解码失败不在此列
/// （那是这首歌/这个文件真有问题），继续沿用「跳过这一首」的老办法。
fn url_expired(msg: &str) -> bool {
    msg.contains("HTTP 403") || msg.contains("HTTP 401") || msg.contains("HTTP 410")
}

/// 同一首「换源重取」的节流：两分钟内只许一次。
///
/// 不节流的话，403 → 重取 → 又是 403 会打转（而且每一轮都烧 9 秒配额）。
/// 只有**同一首**才互相节流：换了一首就该立刻允许，不能因为上一首刚试过
/// 就让这首歌白背一次「不许换源」。
fn allow_rebind(sh: &Shared, index: usize) -> bool {
    let Ok(mut g) = sh.rebind_at.lock() else {
        return false;
    };
    if let Some((i, t)) = *g {
        if i == index && t.elapsed() < Duration::from_secs(120) {
            return false;
        }
    }
    *g = Some((index, Instant::now()));
    true
}

// 和前端同步，在备用地址进入预取表或复用列表之前检查文件标签。
fn check_probe_track(p: &crate::net::ProbeAudio, item: &crate::srchost::ChainItem) -> Result<(), String> {
    if crate::ios_media::title_mismatch(&p.title, &item.title)
        || crate::altsearch::version_mismatch(&p.title, &item.title)
        || crate::altsearch::unexpected_dance_mix(&p.title, &p.artist, &item.title, &item.artist)
    {
        return Err("音频文件与目标曲目或版本不符".into());
    }
    let want = item.duration;
    if want >= 45.0 && p.duration > 0.0 && !looks_like_trial(p, want)
        && (p.duration - want).abs() > (want * 0.06).max(10.0)
    {
        return Err("音频文件时长与目标曲目不符".into());
    }
    Ok(())
}

/// 探活一次可能死在「连接复用失效」上，这种**必须重试**。
///
/// 2026-12-11 的日志里有一整条链路是这样的：
/// `play 失败 idx=24 同曲换源探活失败 直链不可达（... Socket is not connected
/// (os error 57)） -> 往下接`，于是这首歌被判死、直接跳走。
/// 而 os error 57 的含义只是「这条 keep-alive 连接已经被对端关了」——
/// 拿着同一条 URL 重开一次几乎必成，跟「这首歌没有」完全是两件事。
///
/// 只对链路类错误重试：`403` / `不是音频` / `试听片段` 重试多少次都是同一个结果，
/// 那些交给上层换源。
fn probe_audio_retry(
    url: &str,
    tries: usize,
    item: &crate::srchost::ChainItem,
) -> Result<crate::net::ProbeAudio, String> {
    let mut last = String::new();
    for i in 0..tries.max(1) {
        match crate::net::probe_audio(url) {
            Ok(p) => {
                check_probe_track(&p, item)?;
                return Ok(p);
            }
            Err(e) => {
                let retry = link_retryable(&e);
                last = e;
                if !retry || i + 1 >= tries {
                    break;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
        }
    }
    Err(last)
}

/// 这个探活失败是不是「重开一次就好」。
fn link_retryable(e: &str) -> bool {
    const NEEDLES: [&str; 7] = [
        "os error 57",
        "Socket is not connected",
        "Connection reset",
        "connection reset",
        "timed out",
        "Connect error",
        "Connection Failed",
    ];
    NEEDLES.iter().any(|n| e.contains(n))
}

/// 取链原料：`item.raw` 那一份原始 JSON，但**把歌名/歌手补齐**。
///
/// 洛雪给的 `musicInfo` 不一定带 `name` / `singer`，而好几个脚本的「同曲换源」
/// 兜底正是靠这两个字段去别的平台找。2026-12-11 的日志里到处都是
/// `...&name=%20`（空格）和 `same-song:wwwweb:128k: 缺少歌名或歌手，未启用同曲换源`——
/// 明明曲目自己有标题和歌手（卡片、歌词都在用），原料里却是空。
///
/// 只在原字段**为空或缺失**时才补，不覆盖脚本/平台原本给的值。
fn raw_for(item: &crate::srchost::ChainItem) -> Option<serde_json::Value> {
    let text = item.raw.as_deref()?;
    let mut v: serde_json::Value = serde_json::from_str(text).ok()?;
    let Some(o) = v.as_object_mut() else {
        return Some(v);
    };
    let blank = |o: &serde_json::Map<String, serde_json::Value>, k: &str| -> bool {
        o.get(k)
            .and_then(|x| x.as_str())
            .map(|s| s.trim().is_empty())
            .unwrap_or(true)
    };
    if blank(o, "name") && !item.title.trim().is_empty() {
        o.insert("name".to_string(), serde_json::json!(item.title));
    }
    if blank(o, "singer") && !item.artist.trim().is_empty() {
        o.insert("singer".to_string(), serde_json::json!(item.artist));
    }
    /* 有的脚本读 artist，有的读 singer：两边都给，互不影响 */
    if blank(o, "artist") && !item.artist.trim().is_empty() {
        o.insert("artist".to_string(), serde_json::json!(item.artist));
    }
    /*
     * 洛雪歌单（lxmc）里的酷狗歌把各档位 hash 放在 `qualitys[]` / `_qualitys`，
     * 而音源脚本按洛雪 `musicInfo._types[quality].hash` 取档位 hash。缺 `_types` 时
     * 脚本退回顶层 `hash`（128k 的 hash）去要 flac/320k，后端给不出地址——
     * 2026-12-20 日志里连续多首酷狗歌取链失败被自动跳过（离人殇→青玉恋）就是这个形状。
     * 在前端取链路径里由 `enrichMusicInfo` 补齐；原生 relay 走这里，同一套补齐。
     */
    let has_types = o
        .get("_types")
        .and_then(|x| x.as_object())
        .map(|m| !m.is_empty())
        .unwrap_or(false);
    if !has_types {
        let mut types = serde_json::Map::new();
        let lists: Vec<(String, serde_json::Value)> = ["qualitys", "types", "_qualitys"]
            .iter()
            .filter_map(|k| o.get(*k).map(|v| (k.to_string(), v.clone())))
            .collect();
        for (key, val) in lists {
            if key == "_qualitys" {
                if let Some(map) = val.as_object() {
                    for (t, v) in map {
                        let t = t.trim();
                        let Some(h) = v.get("hash").and_then(|x| x.as_str()).map(str::trim) else { continue };
                        if t.is_empty() || h.is_empty() {
                            continue;
                        }
                        let mut obj = types
                            .get(t)
                            .and_then(|x| x.as_object())
                            .cloned()
                            .unwrap_or_default();
                        obj.insert("hash".to_string(), serde_json::json!(h));
                        if let Some(s) = v.get("size") {
                            obj.insert("size".to_string(), s.clone());
                        }
                        types.insert(t.to_string(), serde_json::Value::Object(obj));
                    }
                }
            } else if let Some(arr) = val.as_array() {
                for q in arr {
                    let Some(t) = q
                        .get("type")
                        .or_else(|| q.get("quality"))
                        .and_then(|x| x.as_str())
                        .map(str::trim)
                    else { continue };
                    let Some(h) = q.get("hash").and_then(|x| x.as_str()).map(str::trim) else { continue };
                    if t.is_empty() || h.is_empty() {
                        continue;
                    }
                    let mut obj = serde_json::Map::new();
                    obj.insert("hash".to_string(), serde_json::json!(h));
                    if let Some(s) = q.get("size") {
                        obj.insert("size".to_string(), s.clone());
                    }
                    types.insert(t.to_string(), serde_json::Value::Object(obj));
                }
            }
        }
        if !types.is_empty() {
            o.insert("_types".to_string(), serde_json::Value::Object(types));
        }
    }
    Some(v)
}

/// 同曲换源重取：这条地址死了（403 / 探活不是音频）之后，问平台要一条新的，
/// 从 0 秒接着放。
///
/// `deny` = 刚判死的那条地址。传下去之后 `host.resolve` 会**跳过它**，等别的
/// 源给地址——同一首歌换另一个源往往就有真音频（网易那条免登录 `outer/url`
/// 对会员歌只会回一页 HTML，而别的聚合源拿得到整曲）。
///
/// 和 `respawn_from_other_source` 的区别只有一个：**失败也要有人往下接**。
/// 那条是「流在同一个位置反复断」，失败还能退回同链续播；这条是「这首根本没
/// 放出来」，失败不接就永远是静音。所以失败 / 探活不过都直接 `relay_next`。
/// 同曲换源失败后，沿哪条 relay 轮次继续。
///
/// `Some` = 这是 `relay_dir` 某一轮里触发的换源：失败必须带着**原来的
/// `tries`/`gen`/方向**回到 `relay_fail`，不能重新走 `relay_next` 把 `tries`
/// 重置成 0（2026-12-21 日志：idx=86 试听片段换源失败后 `relay_next` 开了新
/// 一轮，又连跳 87~90 四首，随后整轮重试已满 10 轮）。
/// `None` = 用户点播/拉流失败（地址过期）那条独立入口，失败照旧往下接一首。
#[derive(Clone, Copy)]
struct RelayStep {
    gen: u64,
    tries: usize,
    dir: Dir,
    announce: bool,
}

fn rebind_failed(sh: &Arc<Shared>, tx: &Sender<Cmd>, step: Option<RelayStep>, why: &str) {
    match step {
        Some(st) => relay_fail(sh.clone(), tx.clone(), st.gen, st.tries, st.dir, st.announce, why),
        None => {
            let _ = relay_next(sh, tx);
        }
    }
}

fn rebind_same_track(
    sh: &Arc<Shared>,
    tx: &Sender<Cmd>,
    index: usize,
    deny: Option<&str>,
    step: Option<RelayStep>,
) -> bool {
    let Some(host) = sh.host.get().cloned() else {
        return false;
    };
    let (item, scripts, cookies) = {
        let Ok(c) = sh.chain.lock() else { return false };
        let Some(it) = c.items.iter().find(|i| i.index == index).cloned() else {
            return false;
        };
        (it, c.scripts.clone(), c.cookies.clone())
    };
    if scripts.is_empty() {
        return false;
    }
    let Some(raw) = raw_for(&item) else {
        return false;
    };
    let sh2 = sh.clone();
    let tx2 = tx.clone();
    let gen = sh.load_gen.load(Ordering::SeqCst);
    let deny: Vec<String> = deny.filter(|d| !d.is_empty()).map(|d| vec![d.to_string()]).unwrap_or_default();
    std::thread::spawn(move || {
        let q = crate::srchost::cap_quality(&item.quality, LIVE_CAP);
        let r = host.resolve_excluding(&scripts, &item.platform, &q, &raw, &cookies, 9_000, &deny);
        /* 期间用户自己点了别的歌 / 前端接手了：这次结果作废 */
        if sh2.load_gen.load(Ordering::SeqCst) != gen {
            return;
        }
        if sh2.playing.load(Ordering::SeqCst) {
            return;
        }
        let url = match r {
            Ok(u) if !u.is_empty() => u,
            other => {
                let why = match other {
                    Ok(_) => "空地址".to_string(),
                    Err(e) => e,
                };
                log_line(&format!(
                    "play 失败 idx={index} 同曲换源失败：{why} -> 试跨平台兜底"
                ));
                let q_alt = crate::srchost::cap_quality(&item.quality, LIVE_CAP);
                let alt = alt_resolve_playable(&host, &scripts, &cookies, &item, &q_alt, &deny);
                if sh2.load_gen.load(Ordering::SeqCst) != gen { return; }
                match alt {
                    Ok((url, dur)) => {
                        log_line(&format!("play 失败 idx={index} 跨平台兜底成功（{dur:.0}s）"));
                        let _ = tx2.send(Cmd::Play {
                            src: TrackSrc::Url(url),
                            index,
                            duration_hint: dur,
                            start_at: 0.0,
                            autoplay: true,
                            /* 内部动作：不带代号 */
                            epoch: 0,
                            continuation: None,
                        });
                    }
                    Err(alt_e) => {
                        log_line(&format!(
                            "play 失败 idx={index} 跨平台兜底失败：{alt_e} -> 往下接"
                        ));
                        rebind_failed(&sh2, &tx2, step, &why);
                    }
                }
                return;
            }
        };
        /*
         * 取到链 ≠ 能播：这条新地址照样可能是 404 / 一页 HTML / 试听片段。
         * 探活一次（16KB / 4 秒），过了才喂给播放器。
         */
        let probe = probe_audio_retry(&url, 2, &item);
        if sh2.load_gen.load(Ordering::SeqCst) != gen { return; }
        match probe {
            Ok(p) if p.got >= 8 * 1024 && !looks_like_trial(&p, item.duration) => {
                log_line(&format!(
                    "play 失败 idx={index} 同曲换源成功（{}/{}B）",
                    p.content_type, p.got
                ));
                let dur = if p.duration > 0.0 { p.duration } else { item.duration };
                let _ = tx2.send(Cmd::Play {
                    src: TrackSrc::Url(url),
                    index,
                    duration_hint: dur,
                    start_at: 0.0,
                    autoplay: true,
                    /* 内部动作：不带代号 */
                    epoch: 0,
                    continuation: None,
                });
            }
            Ok(p) => {
                log_line(&format!(
                    "play 失败 idx={index} 同曲换源探活太短 {}B -> 往下接",
                    p.got
                ));
                rebind_failed(&sh2, &tx2, step, &format!("探活太短 {}B", p.got));
            }
            Err(e) => {
                log_line(&format!("play 失败 idx={index} 同曲换源探活失败 {e} -> 往下接"));
                rebind_failed(&sh2, &tx2, step, &e);
            }
        }
    });
    true
}

fn relay_dir(
    sh: &Arc<Shared>,
    tx: &Sender<Cmd>,
    tries: usize,
    dir: Dir,
    announce: bool,
    same: bool,
) -> bool {
    /*
     * 从哪一首往后数。
     *
     * 正常情况是引擎当前下标；但上一轮 relay 已经把卡换成目标曲、声音还在路上
     * 时，`sh.index` 仍是旧歌。这时候用户再按一次下一曲，必须从**挂起的目标**
     * 往后数，否则两下只前进一首、中间那首被跳过（2026-12-05 实报）。
     *
     * 失败重试也走这一条：`relay_target` 此刻正是**刚才废掉的那一首**，
     * 从这里往后走一步就是下一首。
     *
     * **以前这里还叠了一个 `skip` 跳步，两笔账一起算 —— 那是「整片歌从没播过」
     * 的根因（2026-12-09 日志：idx=1 曲终失败后依次试 2 → 4 → 7 → 11，
     * 一步跨 1、2、3、4 首，中间六首既没取链也没出声）。现在只认 `relay_target`，
     * 每次失败只往前挪一首。
     */
    let ticket = sh.recovery_ticket();
    let engine_cur = ticket.index;
    let pending = sh.relay_target.load(Ordering::SeqCst);
    let cur = if pending != usize::MAX { pending } else { engine_cur };
    if cur == usize::MAX {
        return false;
    }
    let step = |chain: &crate::srchost::ChainPayload, from: usize| match dir {
        Dir::Next => next_chain_item(chain, from),
        Dir::Prev => prev_chain_item(chain, from),
    };
    let mut from = cur;
    let mut tries = tries;
    let (scripts, cookies, item, ready, local, raw) = loop {
        let Ok(chain) = sh.chain.lock() else { return false };
        /*
         * `same` = 重试**这一首**而不是下一首。
         *
         * 只给「连着几首都没出声」那条退路用：那种情况不是歌坏了而是网断了，
         * 往后跳等于白扔歌（断网期间跳掉的那几首，用户再也想不起来去听）。
         * 重试同一首，网一回来就接着放。
         */
        let it = if same {
            chain.items.iter().find(|i| i.index == cur).cloned()
        } else {
            step(&chain, from)
        };
        let Some(item) = it else {
            /*
             * 表里没有「当前这首」的下一项 = 前端没把原料递过来
             * （队列刚换、或者 JS 在递之前就锁屏被冻）。这一行是判断
             * 「后台为什么接不上」的关键：链里 0 首 vs 有货但取链失败。
             */
            log_line(&format!(
                "relay 无下一项 cur={cur} chain={}",
                chain.items.len()
            ));
            return false;
        };

        let can_resolve = !chain.scripts.is_empty() && sh.host.get().is_some();
        drop(chain);
        // 锁屏时没有前端消费 ended。缺原料也先查预取和磁盘，再按实际队列顺序
        // 找后续可用项。重试同曲、手动换曲和断网等待都保留原有目标。
        let ready = ready_src(sh, item.index);
        let local = if ready.is_none() { relay_recovery::local_file(&item) } else { None };
        let raw = if can_resolve && ready.is_none() && local.is_none() {
            raw_for(&item)
        } else {
            None
        };
        if sh.recovery_ticket() != ticket {
            return false;
        }
        if ready.is_none() && local.is_none() && raw.is_none() {
            if same || announce || tries >= RELAY_SKIP_MAX || item.index == cur {
                return false;
            }
            from = item.index;
            tries += 1;
            continue;
        }
        let Ok(chain) = sh.chain.lock() else { return false };
        if !chain_has_pending(&chain.items, item.index, &item.id) {
            return false;
        }
        break (chain.scripts.clone(), chain.cookies.clone(), item, ready, local, raw);
    };

    /*
     * **新一轮 relay = 上一轮作废。**
     *
     * 取链要 1~9 秒（音源接口在真机上经常这么慢）。这段时间里用户又按了一次
     * 下一首/上一首，两轮 relay 就会同时在飞：谁先取到链谁出声，另一轮随后
     * 又把歌抢走——用户听到的是「按一下跳两首」，卡上和歌里还会分家。
     *
     * 2026-12-05 实报（app-2026-12-05.log 1796478005~1796478019）：
     *   1796478007 prev → 目标 idx=9 "月亮怎么不说话"（取链中，9 秒）
     *   1796478012 next → 目标 idx=11 "小半"（从**旧的**下标 10 算的，跳过了 10）
     *   1796478016 prev 那轮取链失败 → 退到 idx=8 "本无"
     *   1796478017 next 那轮取链成功 → 放 idx=11 "小半"
     *   → 卡上是「本无」、耳朵里是「小半」，歌名和歌曲信息彻底对不上。
     *
     * `load_gen` 就是这个作废号：新一轮自增，老线程回来时发现自己过期就悄悄
     * 退掉（`Cmd::Play` 那条路也自增，两边共用一个号）。
     *
     * 放在**找到目标之后**才自增：表里没有下一项时什么也不该作废（那一轮
     * relay 还得让它跑完）。
     */
    let gen = ticket.load.wrapping_add(1);
    if sh.recovery_ticket() != ticket || sh.load_gen.compare_exchange(
        ticket.load, gen, Ordering::SeqCst, Ordering::SeqCst,
    ).is_err() {
        return false;
    }

    /*
     * **手里已有这首的地址就直接换：不再现场取链。**
     *
     * · 下一首：预告表已经把接下来几首的直链递过来了（`PrefetchItem.url`）；
     * · 上一首：刚才还在响，地址记在 `recent_src` 里。
     *
     * 两条都是「点下去就换」，把锁屏上下曲从 1~9 秒的等待变成一瞬间
     * （2026-12-06 实报：点了迟迟不换歌，像没点成功）。
     */
    if let Some((src, dur)) = ready {
        /*
         * 卡上的歌名**立刻**换成目标曲（用户 2026-12-06：「点上一曲下一曲延时有点高，
         * 不能点了立马切换歌曲信息，就会让人误以为没点成功」）。`mark_pending`
         * 让心跳别拿旧位置覆盖这张新卡；`Cmd::Play` 落地、`sh.index` 换过去后自动解封。
         */
        sh.relay_target.store(item.index, Ordering::SeqCst);
        /* 卡要提前换，旧歌就得同步停：不然「信息换了、声音还上一首」（2026-12-06） */
        if announce {
            let _ = tx.send(Cmd::HaltForSwitch {
                duration_hint: item.duration,
            });
        }
        crate::smtc::mark_pending(engine_cur);
        card_for(&item);
        sh.auto.store(-1, Ordering::SeqCst);
        sh.relayed.store(item.index as i64, Ordering::SeqCst);
        let d = if dur > 0.0 { dur } else { item.duration };
        log_line(&format!("relay(ready) -> idx={} \"{}\"", item.index, item.title));
        let _ = tx.send(Cmd::Play {
            src,
            index: item.index,
            duration_hint: d,
            start_at: 0.0,
            autoplay: true,
            /* 锁屏上下曲：内部动作，不带代号 */
            epoch: 0,
            continuation: None,
        });
        return true;
    }

    // 本地文件 / 整曲缓存：不用取链，直接接
    //
    // 前端递过来的 `path` 只是「递表那一刻」的快照。整张歌单只递一次之后，
    // 之后播着播着才缓存好的歌这里并不知道——所以 `path` 空的时候再问一次磁盘
    // （`cache_lookup_any`）。断网时这一步就是「还能不能接着放」的分界线。
    if let Some(p) = local {
        /* 卡要提前换，旧歌就得同步停（同 ready 那条，见 `HaltForSwitch`） */
        if announce {
            let _ = tx.send(Cmd::HaltForSwitch {
                duration_hint: item.duration,
            });
        }
        /*
         * 换歌那一刻起，心跳**不许**再拿「引擎此刻的位置」覆盖卡片。
         *
         * 引擎还在播上一首（本地文件也要等下一拍才切），`state_lite()` 报的是旧歌
         * 的秒数；不挡住的话，刚归零的卡一秒后又被推回上一首的位置——用户
         * 2026-12-05 报的「锁屏点下一首，进度条不归零」就是这个。
         */
        crate::smtc::mark_pending(engine_cur);
        sh.relay_target.store(item.index, Ordering::SeqCst);
        /*
         * **auto / relayed 互斥。**
         *
         * `auto` 是「曲终自动接了下一首」的下标，`relayed` 是「用户点了下一首、
         * 原生自己接上」的下标。两者都留在帧里，前端醒来时会取 `max(auto, relayed,
         * index)` 当成「原生此刻在第几首」。
         *
         * 以前 relay 只写 `relayed`、不清 `auto`：曲终自动接到 30、用户又在锁屏上
         * 点下一首接到 31/0 之后，帧里还挂着那个**过期的 auto=30**，前端一醒来
         * 就把队列对齐到 30 —— 界面与卡上那首当场分家，卡片还会跳到另一首
         * （2026-12-05 实报：锁屏点收藏，收藏没进去，卡却换歌了）。
         *
         * relay 接手时上一轮的 `auto` 就该作废：现在这一轮是 relay，不是自动接歌。
         */
        sh.auto.store(-1, Ordering::SeqCst);
        sh.relayed.store(item.index as i64, Ordering::SeqCst);
        card_for(&item);
        log_line(&format!("relay(local) -> idx={} \"{}\"", item.index, item.title));
        let _ = tx.send(Cmd::Play {
            src: TrackSrc::File(p.clone()),
            index: item.index,
            duration_hint: item.duration,
            start_at: 0.0,
            autoplay: true,
            /* 后台 relay 自己接上一首：内部动作，不带代号 */
            epoch: 0,
            continuation: None,
        });
        return true;
    }

    /*
     * 缓存未命中留一行：前端日志里有 `cache hit` 而原生这里是空的时候，
     * 一眼能看出是「递表时还没下完 / id 对不上 / 目录不同」。
     */
    if !item.id.is_empty() {
        log_line(&format!(
            "relay 缓存未命中 idx={} id={}（按 id 在缓存目录里没找到文件，转现场取链）",
            item.index, item.id
        ));
    }
    /*
     * 平台原始对象存的是「原样 JSON 文本」（`RawValue`），这里只解析这一首。
     * 整张歌单几千首要是都展开成 Value 树，内存能吃掉几十 MB。
     */
    let Some(raw) = raw else { return false };
    let Some(host) = sh.host.get().cloned() else { return false };
    if scripts.is_empty() {
        return false;
    }

    /*
     * **取链这几秒：卡先换，声音还在路上。**
     *
     * 2026-12-05 那版是「等取到链再换卡」，为的是不出现「卡上写新歌、耳朵里还是
     * 旧歌」。但真机上取链要 1~9 秒，用户 2026-12-06 的反馈是：「点上一曲下一曲
     * 延时有点高，不能点了立马切换歌曲信息，就会让人误以为没点成功」。
     *
     * 所以改成：**按下去卡就换**，`mark_pending` 让进度条停在 0、不被旧歌的
     * 位置盖回去；取到链、探活过了才真正出声。连按两次的「中间那首被跳过」由
     * `relay_target` 解决——第二次从挂起的目标往后数，而不是从引擎的旧下标。
     *
     * 只动卡片、不动 `relayed` 的那条规矩仍然成立（取链失败时前端不该按
     * 「原生接到了第 N+1 首」对齐过队列）；整轮全废时 `relay_fail` 会把卡退回
     * 实际在播那一首。
     */
    sh.relay_target.store(item.index, Ordering::SeqCst);
    /*
     * 只有这一轮的第一首（`tries == 0`）才提前换卡 / 发 HaltForSwitch。
     * 失败后自动换下一首的候选（`tries > 0`）静默取链，别让锁屏卡在
     * 几个候选之间来回闪；接上了成功路径会换卡，全废由终态统一对齐。
     */
    if announce && tries == 0 {
        /*
         * **旧歌先停。**
         *
         * 卡在下面一行就换成了目标曲；不先把上一首停掉，取链这 1~9 秒里
         * 用户看到的是新歌信息、耳朵里还是上一首（2026-12-06 实报）。
         */
        let _ = tx.send(Cmd::HaltForSwitch {
            duration_hint: item.duration,
        });
        crate::smtc::mark_pending(engine_cur);
        card_for(&item);
    }

    let sh2 = sh.clone();
    let tx2 = tx.clone();
    sh.relay_inflight.fetch_add(1, Ordering::SeqCst);
    std::thread::spawn(move || {
        /* 线程退出（含提前 return / panic）自动把在飞计数减回去 */
        let _relay_guard = RelayGuard(sh2.clone());
        /*
         * 12s：这是**整条链**的等待上限。
         *
         * 2026-12-05 从 15s 收到 9s；2026-12-18 的日志又把它加回 12s：
         * 9s 在三档音质（请求档 + 320k + 128k）之间每档只剩 3 秒，四个脚本
         * 全在「取链超时」边界上回不来，而前台同一首 1 秒就拿到链。多给
         * 3 秒让主档位把正常慢请求跑完，比「全部超时 → 整轮判废」划算。
         * 看门狗已经改成等 relay 真回来再交棒（见 `relay_inflight`），
         * 不会再出现 8 秒抢跑、和这里同时取链的打架。
         */
        let q = crate::srchost::cap_quality(&item.quality, LIVE_CAP);
        log_line(&format!(
            "relay 取链 idx={} \"{}\" q={q}",
            item.index, item.title
        ));
        let r = host.resolve(&scripts, &item.platform, &q, &raw, &cookies, 12_000);
        // 期间用户自己点了别的歌：这次结果作废，绝不能把新歌顶掉
        if sh2.load_gen.load(Ordering::SeqCst) != gen {
            return;
        }
        match r {
            Ok(url) => {
                /*
                 * 取到链 ≠ 能播。
                 *
                 * 前台有三级兜底 + 软/硬校验（见 resolvePlayUrl），后台这条只有
                 * 一次机会：平台给的地址经常是 404、试听片段、甚至一页 HTML。
                 * 直接拿去播的结果就是「切过去了，没有声音」——用户说的
                 * 「后台播放失败率很高」，多数是这一层。
                 *
                 * 探活只要 16KB / 4 秒，探不过就按失败处理（往后跳一首），
                 * 比卡在一首废歌上强。
                 */
                let probe = probe_audio_retry(&url, 2, &item);
                if sh2.load_gen.load(Ordering::SeqCst) != gen { return; }
                match probe {
                    Ok(p) if p.got >= 8 * 1024 => {
                        /*
                         * 试听片段挡在这里：探活读出的真实时长远短于队列声明的
                         * 整首时长时，这段音频是平台塞的试听 + 语音提示，
                         * 喂给播放器用户就会在后台听到「当前音乐仅在 XX 播放」。
                         * 当这条路失败，往后跳一首（relay_fail），和 404 同样处理。
                         */
                        if looks_like_trial(&p, item.duration) {
                            log_line(&format!(
                                "relay 试听片段 idx={} \"{}\" ({:.0}s/{:.0}s)",
                                item.index, item.title, p.duration, item.duration
                            ));
                            /*
                             * 这个源只给试听，不代表别的源也只给试听
                             * （`spawn_ahead` 那边同一个结论）。换一个源再来一次，
                             * 还不行才跳过这首。
                             */
                            if allow_rebind(&sh2, item.index)
                                && rebind_same_track(
                                    &sh2,
                                    &tx2,
                                    item.index,
                                    Some(&url),
                                    Some(RelayStep { gen, tries, dir, announce }),
                                )
                            {
                                log_line(&format!(
                                    "relay 试听片段 idx={} -> 同曲换源重取",
                                    item.index
                                ));
                                return;
                            }
                            if relay_alt_after_probe(
                                &host, &scripts, &cookies, &item, &q, &url, &sh2, &tx2, gen,
                            ) {
                                return;
                            }
                            relay_fail(sh2, tx2, gen, tries, dir, announce, "试听片段");
                            return;
                        }
                        sh2.auto.store(-1, Ordering::SeqCst);
                        sh2.relayed.store(item.index as i64, Ordering::SeqCst);
                        log_line(&format!(
                            "relay -> idx={} \"{}\" ({}/{})",
                            item.index,
                            item.title,
                            p.content_type,
                            p.got
                        ));
                        /*
                         * **这时候才换卡。**
                         *
                         * 取到了链、探活也过了，下一首马上要出声——卡跟着声音一起
                         * 换，用户看到的歌名和耳朵里的歌就是同一首。
                         *
                         * 换歌那一刻起，心跳不许再拿「引擎此刻的位置」覆盖卡片：
                         * 引擎还停在那儿（要等下一拍才切），位置不可信。
                         */
                        crate::smtc::mark_pending(sh2.index.load(Ordering::SeqCst));
                        card_for(&item);
                        /* 探活顺带读出来的真实时长比前端提示准，锁屏进度条靠它 */
                        let dur = if p.duration > 0.0 { p.duration } else { item.duration };
                        let _ = tx2.send(Cmd::Play {
                            src: TrackSrc::Url(url),
                            index: item.index,
                            duration_hint: dur,
                            start_at: 0.0,
                            autoplay: true,
                            /* 后台 relay 现场取链接上：内部动作，不带代号 */
                            epoch: 0,
                            continuation: None,
                        });
                    }
                    Ok(p) => {
                        log_line(&format!(
                            "relay 探活太短 idx={} {} got={}B",
                            item.index, item.title, p.got
                        ));
                        if allow_rebind(&sh2, item.index)
                            && rebind_same_track(
                                &sh2,
                                &tx2,
                                item.index,
                                Some(&url),
                                Some(RelayStep { gen, tries, dir, announce }),
                            )
                        {
                            log_line(&format!(
                                "relay 探活太短 idx={} -> 同曲换源重取",
                                item.index
                            ));
                            return;
                        }
                        if relay_alt_after_probe(
                            &host, &scripts, &cookies, &item, &q, &url, &sh2, &tx2, gen,
                        ) {
                            return;
                        }
                        relay_fail(
                            sh2,
                            tx2,
                            gen,
                            tries,
                            dir,
                            announce,
                            &format!("探活太短 {}B", p.got),
                        );
                    }
                    Err(e) => {
                        log_line(&format!("relay 探活失败 idx={}", item.index));
                        /*
                         * **不是音频 ≠ 这首歌没有。**同一个源给的这条地址对会员歌
                         * 只会回一页 HTML，换别的源往往拿得到整曲——先换源重取，
                         * 还不行才跳过这一首。
                         */
                        if allow_rebind(&sh2, item.index)
                            && rebind_same_track(
                                &sh2,
                                &tx2,
                                item.index,
                                Some(&url),
                                Some(RelayStep { gen, tries, dir, announce }),
                            )
                        {
                            log_line(&format!(
                                "relay 探活失败 idx={} -> 同曲换源重取",
                                item.index
                            ));
                            return;
                        }
                        if relay_alt_after_probe(
                            &host, &scripts, &cookies, &item, &q, &url, &sh2, &tx2, gen,
                        ) {
                            return;
                        }
                        relay_fail(sh2, tx2, gen, tries, dir, announce, &e.to_string());
                    }
                }
            }
            Err(e) => {
                log_line(&format!("relay 失败 idx={} {e}", item.index));
                /* 原平台没拿到链接：跨平台找同名歌再取链（后台没人接手时这是最后的接歌路） */
                match alt_resolve_playable(&host, &scripts, &cookies, &item, &q, &[]) {
                    Ok((url, dur)) => {
                        if sh2.load_gen.load(Ordering::SeqCst) != gen {
                            return;
                        }
                        relay_play_ok(&sh2, &tx2, &item, url, dur, "跨平台兜底");
                    }
                    Err(alt_e) => {
                        log_line(&format!(
                            "relay 跨平台兜底也失败 idx={} {alt_e}",
                            item.index
                        ));
                        relay_fail(sh2, tx2, gen, tries, dir, announce, &e);
                    }
                }
            }
        }
    });
    true
}

/// 后台接管前端交来的待播目标（pending）。
///
/// 触发条件（`require_bg=true`：音频线程 tick 用）：
///   · 不在出声、App 在后台、pending 存在且用户想播（`pending_want && want_play`）；
///   · 没有在飞 relay、没有别的挂起目标、用户没按暂停（`pause_at` 无值、
///     `pause_hold_until == 0`）。
/// `require_bg=false` 给 `Cmd::Resume` 用（用户按播放 = 立即要听，不管前后台）。
///
/// 返回 true = `relay_dir` 已接管（后续成功/失败/重试都由 relay 自己的
/// `relay_fail` / `relay_retry_later` 收口），pending 已清；
/// 返回 false = 链/宿主/网络还没准备好，pending 保留，带节流等下一次。
fn try_pending_relay(sh: &Arc<Shared>, tx: &Sender<Cmd>, require_bg: bool) -> bool {
    let target = sh.pending_target.load(Ordering::SeqCst);
    if target == usize::MAX {
        return false;
    }
    if !sh.pending_want.load(Ordering::SeqCst) || !sh.want_play.load(Ordering::SeqCst) {
        return false;
    }
    if sh.playing.load(Ordering::SeqCst) {
        return false;
    }
    if require_bg && !sh.app_bg.load(Ordering::SeqCst) {
        return false;
    }
    if sh.relay_inflight.load(Ordering::SeqCst) > 0 {
        return false;
    }
    if sh.relay_target.load(Ordering::SeqCst) != usize::MAX {
        return false;
    }
    if sh
        .pause_at
        .lock()
        .map(|g| g.is_some())
        .unwrap_or(true)
    {
        return false;
    }
    if sh.pause_hold_until.load(Ordering::SeqCst) != 0 {
        return false;
    }
    let now = now_ms();
    let try_at = sh.pending_try_at.load(Ordering::SeqCst);
    if try_at != 0 && now < try_at {
        return false;
    }
    sh.pending_try_at
        .store(now.saturating_add(PENDING_RETRY_GAP_MS), Ordering::SeqCst);
    let id = sh.pending_id.lock().map(|g| g.clone()).unwrap_or_default();
    let (ready, chain_len) = {
        let Ok(chain) = sh.chain.lock() else {
            return false;
        };
        (
            chain_has_pending(&chain.items, target, &id),
            chain.items.len(),
        )
    };
    if !ready {
        log_line(&format!(
            "pending: 链未就绪 idx={target} id={id} chain={chain_len} 保留待重试"
        ));
        return false;
    }
    log_line(&format!(
        "pending: 后台接管 idx={target} bg={}",
        sh.app_bg.load(Ordering::SeqCst) as u8
    ));
    /*
     * `relay_dir(same=true)` 用它当起点来「找**这一首**」而不是下一首。
     * 先放进去；失败（宿主/脚本/原料缺失）再恢复 MAX，别把别的路挡死。
     */
    sh.relay_target.store(target, Ordering::SeqCst);
    if relay_dir(sh, tx, 0, Dir::Next, true, true) {
        /* 已交 relay 接管：pending 使命完成，失败自愈由 relay_fail/retry_later 负责 */
        clear_pending_fields(sh);
        log_line(&format!("pending: 已交 relay 接管 idx={target}"));
        true
    } else {
        sh.relay_target.store(usize::MAX, Ordering::SeqCst);
        log_line(&format!(
            "pending: relay 未接管 idx={target}（链/宿主未就绪）保留待重试"
        ));
        false
    }
}

/// 接歌失败时有限换歌，全失败后保留目标并等待恢复，不重复发曲终事件。
///
/// 抽出来是因为「取链失败」和「取到了但探活不过」走的是同一条退路，
/// 早先只有前者会往后跳，后者会拿着一条废链硬播。
///
/// `tries` = 这一轮已经试废了几首（0 = 第一次）。**只用来数次数，不能拿去跳步**：
/// 起点一律是 `relay_target`（刚废掉的那一首），加一步就是下一首。
/// 以前把这两个含义塞进同一个 `skip` 里，一步跨 1/2/3/4 首，中间整片歌从没播过。
fn relay_fail(
    sh: Arc<Shared>,
    tx: Sender<Cmd>,
    gen: u64,
    tries: usize,
    dir: Dir,
    announce: bool,
    err: &str,
) {
    if sh.load_gen.load(Ordering::SeqCst) != gen {
        return;
    }
    /*
     * 连着几首都没出声、而且每一首都是网络错 = 不是歌坏了，是网断了。
     *
     * `relay_fail` 每进来一次就代表「又一首放不出来」。断网的时候继续往后跳，
     * 后台没人看着，整张歌单会被一路吃空（2026-12-09 一分多钟断网吃了五首）。
     * 到这条线就**停在这儿等网**，重试也是重试同一首，不往后再挪一首。
     *
     * 歌真的没有（源明确回了空地址）不算断网——那种情况该跳过这一首，
     * 停在原地反而会让后面的好歌全放不出来。
     */
    let streak = sh.dead_streak.fetch_add(1, Ordering::SeqCst) + 1;
    /* 刚废掉的是哪一首（在下面清 `relay_target` 之前记下来当游标） */
    let failed = sh.relay_target.load(Ordering::SeqCst);
    /*
     * 断网判定有两条证据，任一成立就「停在原地等网」（判据细节见
     * `judge_net_storm`，那里有单测钉住三种形状）：
     *
     * ① 错误串本身是纯网络错（`relay_net_fail`）且连着 3 首没出声——12-09
     *    的老判据；
     * ② **设备级信号一票否决**：最近 90 秒内发生过 DNS 解析失败 / TCP 连接
     *    超时（`srchost::net_storm_recent`），且错误串带超时字样或网络词。
     *
     * ②里连 2 首的要求在 batch20 撤掉了（batch19 加的）：2026-12-14 21:47
     * 真机实锤——设备断网，用户按 prev 落到一首没缓存的歌，**第一首**取链
     * 就废（streak=1，前一首本地文件播成功把计数清了零），旧判据没拦住，
     * 照旧往后跳，用户锁屏拖进度条亲眼看着歌被跳掉。DNS 都解析不了的时刻，
     * 「歌没有」的判定不能当数。
     */
    let stream_bad = crate::srchost::stream_net_fail_recent(90_000);
    let net_storm = judge_net_storm(
        streak,
        err,
        crate::srchost::net_storm_recent(90_000),
        crate::srchost::net_alive_recent(30_000),
    ) || (streak >= 2 && stream_bad && relay_net_fail(err));
    // 断网原地等。自动接歌试满后固定重试目标，期间只接范围内已有可播音频的后续项。
    if net_storm {
        log_line(&format!(
            "relay 连续 {streak} 首没出声（{err}）：按断网处理，停在原地不往后跳"
        ));
        /* 挂起的目标留着：重试的就是这一首 */
        /*
         * 打上「断网等待」标：写进断点快照（`netWait`），进程被 iOS 回收之后
         * 用户再打开 App，restore 看到这个标就自动续播——「停在原地等网」
         * 不是用户按的暂停，不该让他回来还得手动按播放（2026-12-15 日志：
         * 10:27 停在原地，12:32 用户打开 App 只见暂停态）。
         */
        crate::resume::mark_net_wait(true);
    } else {
        /*
         * 换下一首的预算：曲终自动接力保持 3 首；用户已经点名换台的那一轮
         * （`announce=true`）收紧到最多再试 1 首，避免一次切歌连着抢卡跳过
         * 三四首（2026-12-22 日志：199 失败后闪跳 200/201/202）。
         */
        let skip_max = if announce { 1 } else { RELAY_SKIP_MAX };
        if tries < skip_max {
            let mixed = uncertain_no_answer(err);
            log_line(&format!(
                "relay idx={failed} 取链失败（{}，{err}）：换下一首继续（本轮第 {} 次）",
                if mixed { "聚合源未答上来" } else { "源无可用地址" },
                tries + 1
            ));
            /*
             * 后续候选静默尝试：`tries > 0` 让 `relay_dir` 不再提前换卡 / 发
             * HaltForSwitch，但保留原 `announce` 语义（用户点名的这一轮续跳
             * 仍受上面 `skip_max` 收紧）。真接上了成功路径会换卡；全失败时
             * 由下面统一把卡对齐到终态目标。
             */
            if relay_dir(&sh, &tx, tries + 1, dir, announce, false) {
                return;
            }
        } else {
            log_line(&format!(
                "relay 等源 idx={failed} 已重试 {} 轮", sh.relay_rounds.load(Ordering::SeqCst)
            ));
        }
    }
    /*
     * 走到这里 = 断网，或本轮已经跳满预算。**当前曲目保留为 relay_target**，
     * 接下来的重试以这一首为基准。
     *
     * **这里绝不能置 `ended=true`**：前端看到 ended 会从引擎旧下标（如 194
     * 《孤城》）自动 advance 到 195，自己用 WebView 取链并起播——于是卡片
     * 挂着自愈目标 202，耳朵里却突然又响起 195，正是 2026-12-22 13:17 的
     * 「自己切回《写给辛夷的歌》」。终态统一对齐到挂起目标：卡片、smtc、
     * `relay_target`、`relayed` 全部是这一首，前端 `syncNativeIndexRef`
     * 通过 `relayed` 把队列也对齐过来，不再是「旧 index + 新目标」的三方分家。
     */
    if sh.load_gen.load(Ordering::SeqCst) != gen { return; }
    crate::resume::mark_net_wait(net_storm);
    crate::resume::mark_stalled(!net_storm);
    crate::smtc::clear_pending();
    sh.ended.store(false, Ordering::SeqCst);
    let target = if failed != usize::MAX {
        failed
    } else {
        sh.index.load(Ordering::SeqCst)
    };
    if let Some(it) = settle_relay_terminal(&sh, &tx, target) {
        card_for(&it);
        log_line(&format!("relay 等待恢复 idx={}", it.index));
    }
    /*
     * 这时候手里一首能播的都没有。**保活还得续上**：`relay_retry_later` 要等网
     * 回来才有戏，而 iOS 一旦没有音频输出就把进程挂起，那个重试线程跟着冻死。
     * 续 `HOLD_MS` 的静默输出给它机会，到点由主循环收手。
     */
    #[cfg(target_os = "ios")]
    sh.hold_until.store(now_ms() + HOLD_MS, Ordering::SeqCst);
    /*
     * 后台没有前端来救，`ended` 就是**永久静音**。地铁 / 电梯断网几十秒回来，
     * 或者聚合音源站整体抽风几分钟，用户以为播放器挂了。这里挂一个有限次数的
     * 自愈重试：网/源回来了就接着放刚试废的这一首。
     */
    relay_recovery::after_failure(sh, tx, RelayStep { gen, tries, dir, announce }, net_storm);
}

/// relay 全失败后的终态对齐（纯状态 + 停止指令，不碰卡片/宿主）。
///
/// 卡片、`relay_target`、`relayed` 统一到 `target`，引擎 `index` 保持旧歌
/// （`state_lite().0` 依赖它判断引擎是否换歌），并清掉一次性状态。返回命中
/// 的原料项，调用方拿去换卡片 / 打日志。
fn settle_relay_terminal(
    sh: &Shared,
    tx: &Sender<Cmd>,
    target: usize,
) -> Option<crate::srchost::ChainItem> {
    let hit = sh
        .chain
        .lock()
        .ok()
        .and_then(|c| c.items.iter().find(|i| i.index == target).cloned())?;
    if sh.playing.load(Ordering::SeqCst) {
        let _ = tx.send(Cmd::HaltForSwitch {
            duration_hint: hit.duration,
        });
    }
    sh.relay_target.store(hit.index, Ordering::SeqCst);
    sh.auto.store(-1, Ordering::SeqCst);
    sh.relayed.store(hit.index as i64, Ordering::SeqCst);
    sh.playing.store(false, Ordering::SeqCst);
    *sh.started_at.lock().unwrap_or_else(|e| e.into_inner()) = None;
    *sh.position_base.lock().unwrap_or_else(|e| e.into_inner()) = 0.0;
    *sh.played.lock().unwrap_or_else(|e| e.into_inner()) = (0.0, Instant::now());
    if hit.duration > 0.0 {
        *sh.duration.lock().unwrap_or_else(|e| e.into_inner()) = hit.duration;
    }
    Some(hit)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AheadPlan {
    AppendAfter(usize),
    Refresh { index: usize, original: Instant },
}

/// 锁屏后 WebView 不再补表。即使队列够长，队头直链也可能在本曲结束前过期。
fn ahead_plan(sh: &Shared, cur: usize) -> Option<AheadPlan> {
    let duration = *sh.duration.lock().ok()?;
    let remaining = (duration - current_position(sh)).max(0.0);
    let q = sh.prefetch.lock().ok()?;
    if let Some(head) = q.front() {
        // 留出切歌时的网络余量，长音频避免刚换完地址就再次刷新。
        let needed = (remaining + 15.0).min(PF_URL_TTL.as_secs_f64() - 60.0);
        if head.path.as_deref().unwrap_or_default().is_empty()
            && head.at.elapsed().as_secs_f64() + needed >= PF_URL_TTL.as_secs_f64()
        {
            return Some(AheadPlan::Refresh { index: head.index, original: head.at });
        }
    }
    if q.len() >= 2 { return None; }
    Some(AheadPlan::AppendAfter(q.back().map_or(cur, |p| p.index)))
}

fn ahead_push(
    sh: &Shared, ticket: RecoveryTicket, plan: AheadPlan,
    item: &crate::srchost::ChainItem, url: String, dur: f64,
) {
    // 取链期间可能重排了队列，当前曲目仍在原位，此时仅校验当前下标不够。
    {
        let Ok(chain) = sh.chain.lock() else { return };
        if !chain_has_pending(&chain.items, item.index, &item.id) { return; }
        if let AheadPlan::AppendAfter(from) = plan {
            if next_chain_item(&chain, from).map(|it| it.index) != Some(item.index) { return; }
        }
    }
    let Ok(mut q) = sh.prefetch.lock() else { return };
    if !sh.can_recover(ticket) || !sh.playing.load(Ordering::SeqCst) { return; }
    let next = PrefetchItem {
        index: item.index,
        id: item.id.clone(),
        path: None,
        url: Some(url),
        duration: dur,
        title: item.title.clone(),
        artist: item.artist.clone(),
        album: item.album.clone(),
        cover: item.cover.clone(),
        fav: item.fav,
        at: Instant::now(),
    };
    match plan {
        AheadPlan::Refresh { index, original } => {
            let Some(head) = q.front_mut() else { return };
            if head.index != index || head.id != item.id || head.at != original { return; }
            *head = next;
        }
        AheadPlan::AppendAfter(from) => {
            if q.back().map_or(ticket.index, |p| p.index) != from
                || q.iter().any(|p| p.index == item.index) { return; }
            // 原生现场接歌后，空表仍可能记着上一次消费的下标。
            if q.is_empty() { sh.pf_base.store(ticket.index, Ordering::SeqCst); }
            q.push_back(next);
        }
    }
    log_line(&format!("ahead -> idx={}", item.index));
}

/// 起唱之后把下一首的直链先取好（表里已经有货就不动）。
///
/// 后台 JS 被冻住时没人补表，曲终现场取链会有 1~3 秒空白；这首有几分钟，
/// 足够原生慢慢取。等 6 秒起手是为了让前台 JS 的补表先跑——那份带落地校验，
/// 质量比这里高，配额也该优先给它。
fn spawn_ahead(sh: &Arc<Shared>, tx: &Sender<Cmd>) {
    let Some(host) = sh.host.get().cloned() else { return };
    let ticket = sh.recovery_ticket();
    let cur = ticket.index;
    if cur == usize::MAX {
        return;
    }
    let sh2 = sh.clone();
    let tx2 = tx.clone();
    std::thread::spawn(move || {
        /*
         * **一轮不成就再等 30 秒来一轮**（2026-11-29 app.log 定案的一锤子买卖）：
         *
         * 这首有几分钟，以前却只试一次——那天真机上 ahead 在起唱 +6s 开跑，
         * 首条脚本跑了 31 秒（>呼叫方 15.8s 的放弃线，预算被脚本内部的网络
         * 调用软超时顶穿），三条全被判「超时」→ Err → **静默 return，一行
         * 日志都没有**。整首 222 秒播完表还是空的，曲终 relay 从零再撞一遍
         * 同样撞不动 → 静音停播。这就是「连放几首就停」的真身。
         *
         * 现在失败就等 30 秒重试（表被前台补上 / 换歌 / 停播即退出），
         * 并把每轮失败**报出来**——「表为什么一直空」以前完全没法取证。
         */
        /*
         * 试听片段**换源还有救**（2026-11-30 实锤：ahead 对「红尘误此生」只拿到
         * 11s 试听就放弃，同一首用户手动点的时候前台拿到了 235s 整曲——各脚本
         * 返回的源不一样，第一个源是试听不代表源全是）。连着 3 个源都只给试听
         * 才认命：这是这首歌在这批脚本里的固有待遇，重试也不会变。
         */
        let mut trial_skips = 0u32;
        /* 本首已经被探活判死的地址：下一轮取链不要再要它们 */
        let mut dead: Vec<String> = Vec::new();
        /* 表里常备几首：曲终直接接第一首，第二首是「第一首取链失败还能接着接」的余量 */
        /*
         * 3 轮（2026-12-09 从 6 轮再改小）。
         *
         * 8 小时日志里按轮次统计探活失败：第 1 轮 14 次、第 2~6 轮各 17 次——
         * 也就是说有十几首歌是**六轮全部打完**才放弃的，每轮把四个脚本
         * （最慢的那个 18 秒）整个跑一遍，一首歌烧掉一分半。
         *
         * 第 2 轮起本来就在换源（`dead` 列表把上一轮判死的地址排除掉），
         * 再配上 `srchost::health` 的熔断，前两轮还拿不到就基本是这首歌
         * 此刻真没资源了。剩下的交给 relay / 前端回前台时那条现场取链。
         */
        for attempt in 0..3u32 {
            std::thread::sleep(Duration::from_millis(if attempt < 2 { 6_000 } else { 20_000 }));
            if sh2.index.load(Ordering::SeqCst) != cur {
                return; // 换过歌，这份「下一首」已经不作数
            }
            if !sh2.playing.load(Ordering::SeqCst) {
                return; // 停了 / 曲终切换中，接力交给 relay 那条路
            }
            /*
             * **不再「表非空就撒手」**（2026-12-04 定案）。
             *
             * 前台一次递 4 首，播掉一首少一首；表见底的那一刻正好撞上曲终，
             * 于是只能现场取链——静音几十秒，iOS 又把进程挂起，用户看到的就是
             * 「后台一直加载不出来」。这里改成滚动的：不足两首就补一首，
             * 补够两首才收工（前台补上了也直接收，不抢它的配额）。
             */
            if !sh2.can_recover(ticket) { return; }
            let Some(plan) = ahead_plan(&sh2, cur) else { return };
            let (scripts, cookies, item) = {
                let Ok(chain) = sh2.chain.lock() else { return };
                let target = match plan {
                    AheadPlan::AppendAfter(from) => next_chain_item(&chain, from),
                    AheadPlan::Refresh { index, .. } => chain.items.iter().find(|it| it.index == index).cloned(),
                };
                let Some(item) = target else { return };
                (chain.scripts.clone(), chain.cookies.clone(), item)
            };
            if item.path.is_some() || item.raw.is_none() || scripts.is_empty() {
                return;
            }
            let Some(raw) = raw_for(&item) else { return };
            /*
             * 前面几轮探活判死的地址（通常是网易那条免登录直链：会员歌只回一页
             * HTML）。不排除掉的话，下一轮还是同一个源、同一条地址，白重试。
             */
            // ahead 是提前补表、不等曲终，给宽一点（20s）不伤体感
            let url = match host.resolve_excluding(
                &scripts,
                &item.platform,
                &item.quality,
                &raw,
                &cookies,
                20_000,
                &dead,
            ) {
                Ok(u) => u,
                Err(e) => {
                    log_line(&format!(
                        "ahead 失败(第{}轮) idx={} \"{}\" {e}",
                        attempt + 1,
                        item.index,
                        item.title
                    ));
                    /* 原平台没拿到：跨平台找同名歌再取链，成功后直接进预告表 */
                    let q_alt = crate::srchost::cap_quality(&item.quality, LIVE_CAP);
                    match alt_resolve_playable(&host, &scripts, &cookies, &item, &q_alt, &dead) {
                        Ok((alt_url, alt_dur)) => {
                            if sh2.index.load(Ordering::SeqCst) != cur {
                                return;
                            }
                            ahead_push(&sh2, ticket, plan, &item, alt_url, alt_dur);
                            continue;
                        }
                        Err(alt_e) => {
                            log_line(&format!(
                                "ahead 跨平台兜底失败(第{}轮) idx={} {alt_e}",
                                attempt + 1,
                                item.index
                            ));
                            continue;
                        }
                    }
                }
            };
            if sh2.index.load(Ordering::SeqCst) != cur {
                return;
            }
            /*
             * 探一下再进表。
             *
             * 表里的直链是「曲终直接接」的第一优先级——一条 404 / 试听片段的地址
             * 进了表，后台就是「切过去了但没有声音」，而且不会再有人校正它
             * （用户 2026-11-24：后台失败率很高）。探不过当这一轮白取，
             * **下一轮再来**（网络抖动几十秒就过去）；试听片段是这首歌的
             * 固有属性，重试也不会变，直接放弃。
             */
            let dur = match probe_audio_retry(&url, 2, &item) {
                Ok(p) if p.got >= 8 * 1024 => {
                    /*
                     * 试听片段不进预告表（后台曲终直接接它、没人再校正）；
                     * 但别立刻躺平——换一轮源还有救，见 trial_skips 注释。
                     *
                     * 时长探不出来时（服务端不回 content-length、ID3 里也没写，
                     * 2026-12-03「关不上的窗」就是这样：探活过了，曲终接上才发现
                     * 只有 12.7 秒的酷我提示音）只能看体积：整曲 4 分钟至少 3MB，
                     * 1.5MB 以下还声称有两分钟以上的，基本就是试听/提示音。
                     */
                    let suspicious = looks_like_trial(&p, item.duration);
                    if suspicious {
                        trial_skips += 1;
                        if trial_skips >= 3 {
                            log_line(&format!(
                                "ahead 试听片段不进表 idx={} \"{}\" ({:.0}s/{:.0}s {}B) 连{}个源都是试听，放弃",
                                item.index,
                                item.title,
                                p.duration,
                                item.duration,
                                p.total,
                                trial_skips
                            ));
                            return;
                        }
                        log_line(&format!(
                            "ahead 试听片段 idx={} \"{}\" ({:.0}s/{:.0}s {}B) 换源重试({}/{}) url={url}",
                            item.index,
                            item.title,
                            p.duration,
                            item.duration,
                            p.total,
                            trial_skips,
                            3
                        ));
                        dead.push(url);
                        continue;
                    }
                    if p.duration > 0.0 { p.duration } else { item.duration }
                }
                _ => {
                    log_line(&format!(
                        "ahead 探活失败(第{}轮) idx={} \"{}\" url={url}",
                        attempt + 1,
                        item.index,
                        item.title
                    ));
                    /* 这条地址没有音频：下一轮别再要它，否则永远要到同一条 */
                    dead.push(url);
                    continue;
                }
            };
            ahead_push(&sh2, ticket, plan, &item, url, dur);
            continue;
        }
        let _ = tx2; // 只借通道占位：起唱由曲终那条路负责
    });
}

/// 取文件名（错误提示里不暴露完整路径）
fn short_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(path)
        .to_string()
}

/// 当前 Unix 毫秒。只用来算「保活到点没有」「打断过了多久」，不需要绝对准确。
///
/// 用墙钟而不是 `Instant`：iOS 进程被挂起期间 `Instant` 不走（睡 8 小时醒来
/// 只「过去」几十毫秒），所有「等一会儿」的判断都会因此永不到点。
#[allow(dead_code)] // 只有 iOS 用（见 hold_until）
pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 曲终之后允许「静默保活」的上限。
///
/// 这段时间里 AudioUnit 继续跑（渲染静音），iOS 不会把进程挂起，后台 relay 取链
/// 和看门狗才有机会干活。曲终换歌正常只要 1~3 秒；给到 4 分钟是因为**一轮 relay
/// 的最坏耗时就是 4 分钟级别**：5 条脚本各 30 秒预算串行试 + 探活，2026-12-04
/// 日志里实测 190 秒才聚合出「全部取链超时」。原来给 120 秒，正好在 relay
/// 还没回来时就到点停输出 → iOS 立刻挂起进程 → 那一轮取链白跑，用户听到的就是
/// 「这一首放完就停了」。到点仍没接上就收手，免得后台空耗电 + 锁屏卡停在播放中。
#[allow(dead_code)] // 只有 iOS 用
const HOLD_MS: u64 = 240_000;

/// 用户暂停后「暂停态补推」的上限。
///
/// 暂停时我们停掉 AudioUnit（**不**再静音渲染，否则系统会把卡片画成在播），
/// 但保留 `AVAudioSession` active，让暂停的 Now Playing 留在锁屏。App 通常
/// 半分钟内会被系统挂起；在这段还活着的窗口里，对表线程每隔几秒补推一次
/// 暂停态，把「输出刚停」那一刻的推断纠回来。
///
/// 上限 60 分钟只是给对表线程一个自然的收手点，不代表靠它保活。
#[allow(dead_code)] // 只有 iOS 用
const PAUSE_HOLD_MS: u64 = 60 * 60 * 1000;

fn current_position(sh: &Shared) -> f64 {
    let base = *sh.position_base.lock().unwrap_or_else(|e| e.into_inner());
    let started = *sh.started_at.lock().unwrap_or_else(|e| e.into_inner());
    let dur = *sh.duration.lock().unwrap_or_else(|e| e.into_inner());
    let (played, at) = *sh.played.lock().unwrap_or_else(|e| e.into_inner());
    let pos = match started {
        /*
         * 播放中：以「声卡消费到哪儿」为准，两次采样之间按墙钟外推。
         * 最多外推一个 150ms 采样周期，欠载或停滞立即停止插值。
         * 真卡住（网络断流）时不该让歌词继续往前跑。
         */
        Some(_) if sh.playing.load(Ordering::SeqCst) => {
            if sh.media_moving.load(Ordering::Relaxed) {
                played + at.elapsed().as_secs_f64().min(0.15)
            } else {
                played
            }
        }
        _ => base,
    };
    if dur > 0.0 { pos.min(dur) } else { pos }
}

/// 把解码源接上音效 / 频谱并且定好起点。本地与在线共用这一段。
/// catch_unwind 捕到的 panic 载荷 → 可读文本
fn panic_detail(p: &(dyn std::any::Any + Send)) -> String {
    if let Some(s) = p.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = p.downcast_ref::<String>() {
        s.clone()
    } else {
        "未知 panic".to_string()
    }
}

fn attach<S>(
    mixer: &Mixer,
    decoder: S,
    sh: &Shared,
    duration: f64,
    online: bool,
) -> Result<Sink, String>
where
    S: Source + Send + 'static,
{
    /*
     * 平台给的 hint 只能当兜底：没版权 / VIP 的歌，平台只回一段 30 秒试听，
     * hint 却照旧报 4:03 —— 界面按 4 分钟画进度条，播到 30 秒就「莫名其妙结束」。
     * 解码器自己报的长度才是这条音频的真身，明显短于 hint 时采信它，
     * 前端据此发现「只拿到试听」并换平台（2026-11-01 用户反馈）。
     *
     * 只在差得离谱时才覆盖：正常歌平台标 3:58、实际 4:01 这种小出入仍用 hint，
     * 免得进度条总长跟着解码器的估算跳。
     */
    let real = decoder.total_duration().map(|d| d.as_secs_f64()).filter(|d| *d > 1.0);
    /*
     * **试听片段 / 平台提示音：不许出声，直接判这条链失败**（2026-12-03 实锤）。
     *
     * 「关不上的窗」后台曲终自动接下一首，元数据 293 秒、解码器只报 12.7 秒——
     * 那条直链是酷我的「请到客户端收听」提示音。以前这里只把显示时长改成 12.7
     * 接着播：用户听到一段莫名其妙的提示音，播完还自动跳走（他手动点同一首、
     * 换了个源就正常了，说明是源的问题而不是歌的问题）。
     *
     * 为什么播到了这一步才拦：ahead 探活拿不到真实时长时（服务端不给
     * content-length、ID3 里也没有）会**信任元数据**把链放进预告表，
     * 所以这是最后一关。判失败后自动链会跳过这首、手动点的那首由前端换源重试。
     *
     * 只对在线流生效：本地文件/整曲缓存的 hint 来自平台元数据，遇到 DJ 版、
     * 剪辑版时「标 4 分钟实际 90 秒」是正常情况，按试听判会误杀自己的缓存。
     */
    if let (true, Some(d)) = (online, real) {
        if is_trial_clip(d, duration) {
            return Err(format!(
                "只拿到 {d:.0} 秒的试听片段（整曲 {duration:.0} 秒）"
            ));
        }
    }
    let duration = match real {
        Some(d) if duration <= 0.0 || (d < duration * 0.7 && duration - d > 20.0) => d,
        _ => duration,
    };

    let sink = Sink::connect_new(mixer);
    sink.set_volume(*sh.volume.lock().unwrap_or_else(|e| e.into_inner()));
    // 链路：解码（后台线程预取）→ 音效 EQ → 频谱取样 → 声卡。
    // 频谱放在 EQ 之后，看到的才是「实际听到的声音」（调低音时低频条真的会动得更多）
    sink.pause();
    let source = PrefetchSource::new(decoder);
    *sh.media_position.lock().unwrap_or_else(|e| e.into_inner()) = source.clock.reader();
    sh.media_moving.store(false, Ordering::Relaxed);
    let fx = FxSource::new(source, sh.fx.clone());
    sink.append(TapSource::new(fx, sh.spectrum.clone()));

    *sh.duration.lock().unwrap_or_else(|e| e.into_inner()) = duration;
    *sh.position_base.lock().unwrap_or_else(|e| e.into_inner()) = 0.0;
    *sh.started_at.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
    Ok(sink)
}

/// 创建 sink 并挂上解码源；时长优先用 lofty 探测
fn load(
    mixer: &Mixer,
    path: &str,
    sh: &Shared,
    duration_hint: f64,
) -> Result<Sink, String> {
    use lofty::file::AudioFile;

    let p = Path::new(path);
    let file = std::fs::File::open(p).map_err(|e| format!("打开文件失败：{e}"))?;

    let duration = lofty::probe::Probe::open(p)
        .ok()
        .and_then(|probe| probe.read().ok())
        .map(|f: lofty::file::TaggedFile| f.properties().duration().as_secs_f64())
        .filter(|d| *d > 0.0)
        .unwrap_or(duration_hint);

    // rodio/symphonia 遇到畸形文件会直接 panic（unreachable!），
    // 不能让它把播放线程带走——这里兜住，按"文件损坏"提示用户
    let file_len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let decoder = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        // byte_len 必须透传：symphonia 的 isomp4 demuxer 在 try_new 里强制要求
        // MediaSourceStream 报告长度，缺了会报 SeekError(Unseekable) → rodio panic
        let mut b = Decoder::builder().with_data(file);
        if file_len > 0 {
            b = b.with_byte_len(file_len);
        }
        b.build()
    })) {
        Ok(Ok(d)) => d,
        Ok(Err(e)) => return Err(format!("解码器初始化失败：{e}")),
        Err(_) => return Err("这首歌的文件似乎已损坏，解码器无法初始化".to_string()),
    };
    attach(mixer, decoder, sh, duration, false)
}

/// 这个拉流错误是不是「重开一次就好」的连接类故障。
///
/// `Socket is not connected (os error 57)` 是 macOS/iOS 上**复用了一条已经失效的
/// keep-alive 连接**的典型报错（打断、切后台、蓝牙断开之后旧 socket 已经被系统
/// 收掉，连接池里还留着它）。这种错误重开一次基本都成功，可它以前被当成
/// 「这首歌放不了」→ 前端判网络错误 → 直接跳下一首。2026-12-08 的日志里
/// 7 次拉流失败有 8 条是它（同一次重试里两个分片各报一次），用户看到的就是
/// 「被电话打断后按播放，歌直接跳到下一首」。
///
/// 判据只认连接层：HTTP 403/404、解码失败、内容不是音频这些**重试也没用**，
/// 必须让它们原样上报，别把时间浪费在重试上。
fn stream_err_transient(e: &str) -> bool {
    /*
     * **超时不重试**（2026-12-18 补）：`load_remote` 是在音频线程同步跑的，
     * `HttpRangeReader::open` 首包超时已经是 10 秒；再带着 "timed out" 重试
     * 两次就是 30 秒音频线程不 tick、不保活、不写断点，iOS 切后台后大概率
     * 被挂起（日志里前台 pick 成功后进后台再无 `pos played`）。超时交给上层
     * 换源/下一首，比在同一个死地址上死等三遍强。
     */
    const NEEDLES: [&str; 10] = [
        "Socket is not connected",
        "os error 57",
        "Connection reset",
        "os error 54",
        "Broken pipe",
        "os error 32",
        "connection closed",
        "connection aborted",
        "UnexpectedEof",
        "unexpected end of file",
    ];
    NEEDLES.iter().any(|n| e.contains(n))
}

/// 在线曲目：HTTP Range 流式解码（带一次连接级重试）。
///
/// 时长只能用前端从平台结果里带过来的 `duration_hint`（搜索/歌单接口都给秒数），
/// 远端文件不先下完是拿不到权威时长的；拿不到就让它是 0，进度条按未知处理。
fn load_remote(
    mixer: &Mixer,
    url: &str,
    sh: &Shared,
    duration_hint: f64,
) -> Result<Sink, String> {
    let mut last = String::new();
    /* 1 次原始 + 2 次重试。退避只为了错开「旧 socket 还没被内核回收」那一瞬 */
    for attempt in 0..3u32 {
        match load_remote_once(mixer, url, sh, duration_hint) {
            Ok(s) => {
                if attempt > 0 {
                    log_line(&format!("拉流重试第 {} 次成功", attempt));
                }
                return Ok(s);
            }
            Err(e) => {
                if !stream_err_transient(&e) {
                    return Err(e);
                }
                last = e;
                if attempt < 2 {
                    log_line(&format!("拉流失败（第 {} 次，连接级）：{last}", attempt + 1));
                    std::thread::sleep(Duration::from_millis(if attempt == 0 { 250 } else { 700 }));
                }
            }
        }
    }
    Err(last)
}

fn load_remote_once(
    mixer: &Mixer,
    url: &str,
    sh: &Shared,
    duration_hint: f64,
) -> Result<Sink, String> {
    let reader = crate::net::HttpRangeReader::open(url)
        .map_err(|e| format!("拉流失败：{e}"))?;
    let duration = if duration_hint > 0.0 { duration_hint } else { 0.0 };

    // 缓冲进度条要用的两个数：总字节 + 已取字节前沿（reader 被 decoder 接管后仍持续更新）
    sh.buf_total
        .store(reader.byte_len(), std::sync::atomic::Ordering::Relaxed);
    *sh.buf_fetched.lock().unwrap_or_else(|e| e.into_inner()) = reader.fetched_handle();

    // 失败取证：解码器给的报错往往只有一句「unsupported」，用户没法判断是谁的锅。
    // 先把 Content-Type 和内容开头的字节记下来——是 HTML 错误页、JSON、还是真音频一眼可辨。
    let ct = reader.content_type().to_string();
    let mut sniff_note = String::new();
    {
        use std::io::{Read as _, Seek as _, SeekFrom};
        let mut r = reader;
        let mut head = [0u8; 16];
        if let Ok(n) = r.read(&mut head) {
            if n > 0 {
                let _ = r.seek(SeekFrom::Start(0)); // 拨回开头，解码器看到的仍是完整流
                let hex: Vec<String> = head[..n].iter().map(|b| format!("{b:02X}")).collect();
                sniff_note = format!("type={ct} head={}", hex.join(" "));
            }
        }
        load_remote_inner(mixer, r, sh, duration, &sniff_note)
    }
}

fn load_remote_inner(
    mixer: &Mixer,
    reader: crate::net::HttpRangeReader,
    sh: &Shared,
    duration: f64,
    sniff_note: &str,
) -> Result<Sink, String> {
    // byte_len 必须透传：symphonia 的 isomp4 demuxer 在 try_new 里强制要求
    // MediaSourceStream 报告长度，缺了会报 SeekError(Unseekable) → rodio panic
    //（kuwo 的稻香等 M4A 就是这么炸的，rodio 0.20 的 ReadSeekSource 不透传）
    let total = reader.byte_len();
    let ct = reader.content_type().to_string();
    let decoder =
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let mut b = Decoder::builder().with_data(reader);
            if total > 0 {
                b = b.with_byte_len(total);
            }
            if !ct.is_empty() && ct.starts_with("audio/") {
                b = b.with_mime_type(&ct);
            }
            b.build()
        })) {
            Ok(Ok(d)) => d,
            Ok(Err(e)) => {
                return Err(format!("解码失败（可能不是音频文件）：{e} [{sniff_note}]"))
            }
            Err(x) => {
                let detail = panic_detail(x.as_ref());
                return Err(format!("解码器异常退出：{detail} [{sniff_note}]"));
            }
        };
    attach(mixer, decoder, sh, duration, true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::srchost::{ChainItem, ChainPayload};

    #[test]
    fn seek_after_decoder_reached_eof_while_audio_still_buffered() {
        for tail in [0, 123] {
            let samples: Vec<f32> = (0..(PF_BLOCK * 3 + tail)).map(|n| n as f32).collect();
            let decoder = rodio::buffer::SamplesBuffer::new(1, 8_000, samples);
            let mut source = PrefetchSource::new(decoder);
            // 解码线程已经预读完整首，声卡还没消费完。回拖后仍能读到正确位置的样本。
            assert_eq!(source.next(), Some(0.0));
            source.try_seek(Duration::from_millis(250)).unwrap();
            let (epoch, block) = source.rx.recv_timeout(Duration::from_secs(1)).unwrap();
            assert_eq!(epoch, 1);
            assert_eq!(block.first(), Some(&2000.0));
            source.queue.push_back((epoch, block));
            // 等剩余块入队后模拟音频回调，正常曲终不应误入欠载补静音。
            loop {
                let item = source.rx.recv_timeout(Duration::from_secs(1)).unwrap();
                let eof = item.1.is_empty();
                source.queue.push_back(item);
                if eof { break; }
            }
            assert_eq!(source.by_ref().count(), PF_BLOCK * 3 + tail - 2000);
            assert_eq!(source.next(), None);
        }
    }

    #[test]
    fn underrun_padding_keeps_last_decoded_position() {
        let (tx, rx) = mpsc::sync_channel(2);
        let (cmd, _commands) = mpsc::channel();
        let mut source = PrefetchSource {
            rx, cmd, clock: MediaClock::new(8_000, 1), epoch: 0, queue: VecDeque::new(),
            cur: vec![0.0; 800], idx: 0, sample_rate: 8_000, channels: 1, total: None,
            starve_since: None, hold: 0, ramp: 1.0, ramp_step: 0.01, last: 0.0,
        };
        let read = source.clock.reader();
        for _ in 0..800 { assert_eq!(source.next(), Some(0.0)); }
        assert_eq!(f64::from_bits(read.load(Ordering::Relaxed)), 0.1);
        for _ in 0..PF_HOLD { assert!(source.next().is_some()); }
        assert!(source.starve_since.is_some());
        assert_eq!(f64::from_bits(read.load(Ordering::Relaxed)), 0.1);
        tx.send((0, vec![0.25; 800])).unwrap();
        for _ in 0..800 { assert!(source.next().is_some()); }
        assert_eq!(f64::from_bits(read.load(Ordering::Relaxed)), 0.2);
    }

    #[test]
    fn underrun_keeps_stereo_frames_aligned() {
        let (tx, rx) = mpsc::sync_channel(2);
        let (cmd, _commands) = mpsc::channel();
        let mut source = PrefetchSource {
            rx, cmd, clock: MediaClock::new(44_100, 2), epoch: 0, queue: VecDeque::new(),
            cur: Vec::new(), idx: 0, sample_rate: 44_100, channels: 2, total: None,
            starve_since: None, hold: 0, ramp: 1.0, ramp_step: 1.0, last: 0.0,
        };
        for _ in 0..3 {
            assert_eq!(source.next(), Some(0.0));
            assert_eq!((source.hold + 1) % 2, 0);
            tx.send((0, vec![0.25, -0.25])).unwrap();
            for _ in 0..source.hold { source.next().unwrap(); }
            assert_eq!(source.next(), Some(0.25));
            assert_eq!(source.next(), Some(-0.25));
            source.last = 0.0;
        }
    }

    #[test]
    fn background_probe_rejects_different_editions_before_reuse() {
        let mut target = item(5);
        target.title = "牡丹亭".into();
        target.artist = "测试歌手".into();
        target.duration = 180.0;
        let mut probe = crate::net::ProbeAudio {
            status: 206, got: 16384, total: 3_000_000, content_type: "audio/mpeg".into(),
            duration: 180.8, title: String::new(), artist: String::new(),
        };
        assert!(check_probe_track(&probe, &target).is_ok());
        for title in ["牡丹亭 (EDM)", "牡丹亭（电音版）", "牡丹亭 (Club Mix)", "别的歌"] {
            probe.title = title.into();
            assert!(check_probe_track(&probe, &target).is_err(), "{title}");
        }
        probe.title = target.title.clone();
        probe.artist = "DJ 测试".into();
        assert!(check_probe_track(&probe, &target).is_err());
        target.artist = probe.artist.clone();
        assert!(check_probe_track(&probe, &target).is_ok());
        probe.duration = 215.0;
        assert!(check_probe_track(&probe, &target).is_err());
    }

    fn item(index: usize) -> ChainItem {
        ChainItem {
            index,
            id: format!("tx_{index}"),
            platform: "tx".into(),
            quality: "320k".into(),
            raw: Some(serde_json::json!({ "songmid": format!("m{index}") }).to_string()),
            duration: 200.0,
            title: format!("t{index}"),
            artist: String::new(),
            album: String::new(),
            cover: String::new(),
            path: None,
            fav: false,
        }
    }

    /// 欠载忍耐必须按「秒」而不是按轮数：300 轮 × 193 采样 / 44.1k 立体声只有 0.66s，
    /// 打断后重建流 seek 断点时目标分片常要 1~3s 才回来 → 过去每 0.66s 报一次曲终
    /// （2026-12-16 21:39 实锤，锁屏点播放 → end → 续播 → end → 换源失败）。
    #[test]
    fn underrun_grace_is_seconds_not_fraction() {
        assert!(
            PF_STARVE_MAX_MS >= 10_000,
            "欠载宽限又缩回 {PF_STARVE_MAX_MS}ms，会回到 0.66s 断流的老毛病"
        );
    }

    /// 短曲终（断流）不能再把位置写成时长：进度条跳尾 + silent-end 切歌
    /// 都是它引出来的（2026-12-16 21:18 实锤）。
    #[test]
    fn short_end_rests_at_breakpoint_not_duration() {
        assert_eq!(end_resting_pos(true, 67.15, 292.0), 67.15);
        assert_eq!(end_resting_pos(false, 292.0, 292.0), 292.0);
        assert_eq!(end_resting_pos(false, 66.5, 292.0), 292.0);
    }

    /// 前端约定：items 按播放顺序排，第一项是当前这首。
    #[test]
    fn next_chain_item_follows_order() {
        let chain = ChainPayload {
            scripts: vec![],
            cookies: Default::default(),
            items: vec![item(5), item(6), item(7)],
            looping: false,
        };
        assert_eq!(next_chain_item(&chain, 5).map(|i| i.index), Some(6));
        assert_eq!(next_chain_item(&chain, 6).map(|i| i.index), Some(7));
        // 不循环的窗口用完：不能再接，交给前端
        assert_eq!(next_chain_item(&chain, 7).map(|i| i.index), None);
        // 当前下标不在表里（队列刚换）→ 拿第一项
        assert_eq!(next_chain_item(&chain, 99).map(|i| i.index), Some(5));
    }

    /// 锁屏「上一曲」：走队列顺序里的前一项，和 `next` 完全对称。
    ///
    /// 2026-12-05 用户报「锁屏按下一曲没反应、歌还停了」，修的时候把方向
    /// 抽成了参数——奇数项的后一项是偶数项、偶数项的前一项是奇数项，
    /// 这两条得同时成立，否则会有一侧偷偷跳过一首。
    #[test]
    fn prev_chain_item_follows_order() {
        let chain = ChainPayload {
            scripts: vec![],
            cookies: Default::default(),
            items: vec![item(5), item(6), item(7)],
            looping: false,
        };
        assert_eq!(prev_chain_item(&chain, 6).map(|i| i.index), Some(5));
        assert_eq!(prev_chain_item(&chain, 7).map(|i| i.index), Some(6));
        // 不循环：队头没有上一首，交给前端
        assert_eq!(prev_chain_item(&chain, 5).map(|i| i.index), None);
        // 当前下标不在表里（队列刚换）→ 和 `next` 一致，拿第一项
        assert_eq!(prev_chain_item(&chain, 99).map(|i| i.index), Some(5));
    }

    /// 循环队列里「上一曲」从队头回到队尾。
    #[test]
    fn prev_chain_item_wraps_when_looping() {
        let chain = ChainPayload {
            scripts: vec![],
            cookies: Default::default(),
            items: vec![item(5), item(6), item(7)],
            looping: true,
        };
        assert_eq!(prev_chain_item(&chain, 5).map(|i| i.index), Some(7));
        assert_eq!(prev_chain_item(&chain, 6).map(|i| i.index), Some(5));
    }

    /// 首尾相接：走到窗口末尾回到第一项。**这是「后台永远不停」的关键**。
    #[test]
    fn next_chain_item_wraps_when_looping() {        let chain = ChainPayload {
            scripts: vec![],
            cookies: Default::default(),
            items: vec![item(5), item(6), item(7)],
            looping: true,
        };
        assert_eq!(next_chain_item(&chain, 5).map(|i| i.index), Some(6));
        assert_eq!(next_chain_item(&chain, 6).map(|i| i.index), Some(7));
        assert_eq!(next_chain_item(&chain, 7).map(|i| i.index), Some(5));
        // 一整个周期之后还是同一套顺序，永远接得下去
        assert_eq!(next_chain_item(&chain, 5).map(|i| i.index), Some(6));
    }

    /// 单曲循环：窗口只有一条，靠回绕无限重放同一首
    #[test]
    fn next_chain_item_repeat_one() {
        let chain = ChainPayload {
            scripts: vec![],
            cookies: Default::default(),
            items: vec![item(3)],
            looping: true,
        };
        assert_eq!(next_chain_item(&chain, 3).map(|i| i.index), Some(3));
        assert_eq!(next_chain_item(&chain, 3).map(|i| i.index), Some(3));
    }

    fn seed(sh: &Shared, items: Vec<PrefetchItem>, base: usize) {
        *sh.prefetch.lock().unwrap() = items.into();
        sh.pf_base.store(base, Ordering::SeqCst);
    }

    fn pf(index: usize) -> PrefetchItem {
        PrefetchItem {
            index,
            id: format!("online:test:{index}"),
            path: None,
            url: Some(format!("https://example.com/{index}.mp3")),
            duration: 200.0,
            title: format!("t{index}"),
            artist: String::new(),
            album: String::new(),
            cover: String::new(),
            fav: false,
            at: Instant::now(),
        }
    }

    /// 正常情况下：表就是从当前这首算起的，直接吃队头，起点往前挪一首。
    #[test]
    fn late_prefix_cannot_restore_consumed_or_replaced_tracks() {
        let (p, _) = bare_player();
        p.shared.index.store(0, Ordering::SeqCst);
        p.set_prefetch(vec![pf(1)], Some(0), 0);
        p.set_prefetch(vec![pf(1), pf(2)], Some(0), 1);
        assert_eq!(take_next_prefetch(&p.shared).unwrap().index, 1);
        p.set_prefetch(vec![pf(1), pf(2), pf(3)], Some(0), 2);
        p.shared.index.store(1, Ordering::SeqCst);
        assert_eq!(take_next_prefetch(&p.shared).unwrap().index, 2);
        assert!(p.shared.prefetch.lock().unwrap().is_empty());
        p.set_prefetch(vec![pf(7)], Some(0), 0);
        p.set_prefetch(vec![pf(1), pf(2)], Some(0), 1);
        assert_eq!(p.shared.prefetch.lock().unwrap()[0].index, 7);
    }

    #[test]
    fn prefetch_shuffle_preserves_lower_indices_after_manual_skip() {
        let sh = Shared::default();
        sh.index.store(4, Ordering::SeqCst);
        let mut local = pf(4);
        local.url = None;
        local.path = Some("shuffle.wav".into());
        *sh.track.lock().unwrap() = local.path.clone();
        seed(&sh, vec![local, pf(1), pf(6)], 7);
        assert_eq!(take_next_prefetch(&sh).unwrap().index, 1);
        sh.index.store(1, Ordering::SeqCst);
        assert_eq!(take_next_prefetch(&sh).unwrap().index, 6);
    }

    #[test]
    fn prefetch_rejects_same_index_from_another_source() {
        let sh = Shared::default();
        sh.index.store(4, Ordering::SeqCst);
        sh.remote.store(true, Ordering::SeqCst);
        *sh.track.lock().unwrap() = pf(9).url;
        seed(&sh, vec![pf(4), pf(1), pf(6)], 7);
        assert!(take_next_prefetch(&sh).is_none());
        assert!(sh.prefetch.lock().unwrap().is_empty());
        assert_eq!(sh.pf_base.load(Ordering::SeqCst), usize::MAX);
    }

    #[test]
    fn late_prefix_cannot_extend_a_new_source_for_the_same_track() {
        let (p, _) = bare_player();
        let mut replaced = pf(4);
        replaced.url = pf(9).url;
        p.set_prefetch(vec![replaced], Some(7), 0);
        p.set_prefetch(vec![pf(4), pf(1)], Some(7), 1);
        assert_eq!(p.shared.prefetch.lock().unwrap().len(), 1);
    }

    #[test]
    fn prefetch_taken_in_order() {
        let sh = Shared::default();
        sh.index.store(5, Ordering::SeqCst);
        seed(&sh, vec![pf(6), pf(7)], 5);
        assert_eq!(take_next_prefetch(&sh).map(|i| i.index), Some(6));
        assert_eq!(sh.pf_base.load(Ordering::SeqCst), 6);
        assert_eq!(sh.prefetch.lock().unwrap().len(), 1);
        /* 第二首照样取得到（表内的起点已经跟着挪到 6） */
        sh.index.store(6, Ordering::SeqCst);
        assert_eq!(take_next_prefetch(&sh).map(|i| i.index), Some(7));
    }

    /// **用户连点「下一首」之后**：队列已经在第 8 首，表还是从第 5 首算的。
    /// 这时候绝不能把队头 6 当成「下一首」——那正是「自动切到前面去了」。
    #[test]
    fn prefetch_dropped_when_user_moved_queue() {
        let sh = Shared::default();
        sh.index.store(8, Ordering::SeqCst);
        seed(&sh, vec![pf(6), pf(7), pf(8)], 5);
        assert!(take_next_prefetch(&sh).is_none());
        /* 整表已作废，交给 relay */
        assert_eq!(sh.prefetch.lock().unwrap().len(), 0);
    }

    /// **表里只剩「已经播过的那一首」时，不许把它当下一首重播。**
    ///
    /// 2026-12-03 app.log 的形状：窗口 `[3,4,5,6]` 边播边吃，吃到只剩 `[6]`，
    /// 而 `cur` 刚好走到 6、`base` 停在 5——旧逻辑看见队头 == cur 就当成
    /// 「下一首」，一拍两散放完又重放了一遍。正确行为是判表已用尽，交给 relay。
    #[test]
    fn prefetch_exhausted_does_not_replay_current() {
        let sh = Shared::default();
        sh.index.store(6, Ordering::SeqCst);
        seed(&sh, vec![pf(6)], 5);
        assert!(take_next_prefetch(&sh).is_none());
        /* 过期项要清掉，别留着下一轮又撞一次 */
        assert_eq!(sh.prefetch.lock().unwrap().len(), 0);
    }

    /// 起点落后但表还有效（2026-11-30 app.log 实锤：`cur=16 base=15
    /// 表=[16,17,18]`——JS 刚睡醒补的表，下标还没对齐）。旧逻辑整表作废，
    /// 三条直链白扔、曲终去撞 relay；新逻辑摘掉过期队头接着吃 17。
    #[test]
    fn prefetch_kept_when_base_lags_behind() {
        let sh = Shared::default();
        sh.index.store(16, Ordering::SeqCst);
        sh.remote.store(true, Ordering::SeqCst);
        *sh.track.lock().unwrap() = pf(16).url;
        seed(&sh, vec![pf(16), pf(17), pf(18)], 15);
        assert_eq!(take_next_prefetch(&sh).map(|i| i.index), Some(17));
        /* 16 被摘掉，17 之后照常续 */
        assert_eq!(sh.prefetch.lock().unwrap().len(), 1);
        sh.index.store(17, Ordering::SeqCst);
        assert_eq!(take_next_prefetch(&sh).map(|i| i.index), Some(18));
    }

    /// **换队列（新歌单从 0 起）后，旧歌单的表必须整张作废。**
    ///
    /// 2026-12-04 用户报「音频和歌曲信息对不上」的现场：
    /// 41 首的旧歌单递过 `base=15` 的表 `[16..21]`，用户切到 1314 首的新歌单
    /// （`load idx=0`），前端那一轮预取被 iOS 冻死没递新表。曲终时
    /// `cur=0 / base=15`——旧逻辑按「摘掉 ≤ cur」清，表里每一项都 > 0 全留下，
    /// 队头 16 被当成本队列的下一首：声音是旧歌单第 16 首，界面显示新队列第 16 首。
    #[test]
    fn prefetch_dropped_when_queue_replaced() {
        let sh = Shared::default();
        sh.index.store(0, Ordering::SeqCst);
        seed(&sh, vec![pf(16), pf(17), pf(18)], 15);
        assert!(take_next_prefetch(&sh).is_none());
        assert_eq!(sh.prefetch.lock().unwrap().len(), 0);
        /* 起点打回「不可信」，免得下一首又拿这张空表去比 */
        assert_eq!(sh.pf_base.load(Ordering::SeqCst), usize::MAX);
    }

    /// 从没递过表（`pf_base == usize::MAX`）时不能走「往后索引」的清理分支，
    /// 否则 MAX > cur 恒成立、表被白清。
    #[test]
    fn prefetch_without_base_still_works() {
        let sh = Shared::default();
        sh.index.store(3, Ordering::SeqCst);
        if let Ok(mut q) = sh.prefetch.lock() {
            q.push_back(pf(4));
        }
        assert_eq!(take_next_prefetch(&sh).map(|i| i.index), Some(4));
    }

    /// 单曲循环：表里每一项都是当前这首，起点一路跟着。
    #[test]
    fn prefetch_repeat_one_keeps_same_index() {
        let sh = Shared::default();
        sh.index.store(4, Ordering::SeqCst);
        seed(&sh, vec![pf(4), pf(4)], 4);
        assert_eq!(take_next_prefetch(&sh).map(|i| i.index), Some(4));
        assert_eq!(take_next_prefetch(&sh).map(|i| i.index), Some(4));
        assert!(take_next_prefetch(&sh).is_none());
    }

    /// 拉流重试的判据：连接级错误必须重试，业务错误一次都不许多试。
    ///
    /// 2026-12-08 的日志里，「打断之后按播放直接跳到下一首」就是
    /// `Socket is not connected` 被当成「这首歌放不了」——其实重开一次就好。
    #[test]
    fn transient_stream_errors() {
        assert!(stream_err_transient("拉流失败：Socket is not connected (os error 57)"));
        assert!(stream_err_transient("Connection reset by peer"));
        assert!(stream_err_transient("Broken pipe (os error 32)"));
        /* 这些重试也没用，必须原样上报（超时也算：音频线程同步建流，
         * 10 秒 × 3 次会把 tick/保活全冻住；交给上层换源/下一首） */
        assert!(!stream_err_transient("拉流失败：timed out"));
        assert!(!stream_err_transient("HTTP 403 Forbidden"));
        assert!(!stream_err_transient("解码失败（可能不是音频文件）：unsupported"));
        assert!(!stream_err_transient("拉流失败：HTTP 404 "));
    }

    /// 「地址过期」和「这首歌没有」要分开：前者同曲换源还能救回来。
    ///
    /// 2026-12-09 的日志里，`play 失败 idx=26..30 remote=true: HTTP 403` 一秒内
    /// 连跳五首——五首**一次都没响过**，用户看到的就是「跳过歌曲」。
    #[test]
    fn expired_url_errors() {
        assert!(url_expired("拉流失败：HTTP 403 "));
        assert!(url_expired("拉流失败：HTTP 401 Unauthorized"));
        assert!(url_expired("拉流失败：HTTP 410 Gone"));
        assert!(!url_expired("拉流失败：HTTP 404 "));
        assert!(!url_expired("解码失败（可能不是音频文件）"));
        assert!(!url_expired("Socket is not connected (os error 57)"));
    }

    /// 「断网」和「这首歌没有」必须分开判：前者继续往后跳会把歌单吃空，
    /// 后者停在原地会让后面的好歌全放不出来。
    ///
    /// 两条用例都取自 2026-12-09 的真实日志。
    #[test]
    fn net_fail_judgement() {
        /* 断网：全都是网络错，没有任何一条源说「我没有这首歌」 */
        assert!(relay_net_fail(
            "轻量音源: 音质 320k: 网络请求失败；星海音乐源: 取链超时；星澜聚合音源: 取链超时"
        ));
        assert!(relay_net_fail(
            "直链不可达（https://music.163.com/song/media/outer/url?id=1.mp3: Network Error: Socket is not connected (os error 57)）"
        ));
        assert!(relay_net_fail("网易云/星海音乐源: 冷却中（还剩 240s）"));
        /* 歌真的没有：源明确答了「空地址 / 未找到可播链接」 */
        assert!(!relay_net_fail(
            "轻量音源: 音质 128k: 当前歌曲未找到可播链接：wwwweb:wy:128k: HTTP 404；星海音乐源: 取链超时"
        ));
        assert!(!relay_net_fail("星海音乐源: 音质 128k 返回了空地址"));
        assert!(!relay_net_fail("音源未声明支持 wy"));
        assert!(!relay_net_fail("试听片段"));
        /* 探活拿到一页 HTML：这条链接没有音频，不是网断 */
        assert!(!relay_net_fail("直链返回的不是音频（text/html;charset=utf8）"));
    }

    /// 预告表里的直链有保鲜期，本地路径没有。
    #[test]
    fn prefetch_url_expires() {
        let fresh = pf(1);
        assert!(fresh.fresh());
        let mut old = pf(2);
        old.at = Instant::now() - PF_URL_TTL - Duration::from_secs(1);
        assert!(!old.fresh());
        /* 本地文件永远是新鲜的：清过缓存才算死，那是另一条判据 */
        let mut local = pf(3);
        local.url = None;
        local.path = Some("/tmp/x.mp3".into());
        local.at = Instant::now() - PF_URL_TTL - Duration::from_secs(1);
        assert!(local.fresh());
    }

    /// 过期的队头必须被丢掉，交给 relay 现场取链——
    /// 拿它去接的结果是 403 + 整首跳过（2026-12-09 连跳五首）。
    #[test]
    fn prefetch_expired_skipped_and_dropped() {
        let sh = Shared::default();
        sh.index.store(5, Ordering::SeqCst);
        let mut a = pf(6);
        a.at = Instant::now() - PF_URL_TTL - Duration::from_secs(1);
        seed(&sh, vec![a, pf(7)], 5);
        /* 6 过期 → 丢掉；7 还热 → 用它 */
        assert_eq!(take_next_prefetch(&sh).map(|i| i.index), Some(7));
        assert_eq!(sh.prefetch.lock().unwrap().len(), 0);
    }

    /// 「取链失败 → 按断网还是按歌没有」的判据（`judge_net_storm`）。
    ///
    /// 形状全部来自真机日志（2026-12-09 / 12-14 / 12-16 / 12-17）：
    #[test]
    fn net_storm_judgment() {
        /* 形状一：真断网（2026-12-14 21:47 实锤串）——轻量源秒答了「未找到可播
         * 链接 HTTP 410」，聚合源全是「取链超时」，90s 内 DNS 风暴确凿，
         * 且**没有任何 HTTP 应答完成**（net_alive=false）。
         * streak=1（前一首本地文件刚播成功清了零）也必须按断网处理。 */
        let dead_net = "音质 128k: 当前歌曲未找到可播链接：kg-mobile:128k: 酷狗 playInfo 没有返回播放地址；wwwweb:kg:128k: HTTP 410；星海音乐源: 取链超时；星澜聚合音源 (StellarWave): 取链超时；杰翔聚合音源: 取链超时";
        assert!(
            judge_net_storm(1, dead_net, true, false),
            "设备级断网信号 + 超时 + 无 HTTP 应答：第一首就该按断网处理"
        );
        /* 形状一·补（2026-12-17 09:57 实锤，同一形状、相反结论）：《同床知己
         * (幸福版)》轻量源秒答「HTTP 410 / 没有返回播放地址 / 没有备用歌曲」
         * （酷狗酷我服务器都正常应答了 = 网是通的），星海/杰翔拖满预算报
         * 「取链超时」，死域名 yy.zddyr.top 刷 DNS 失败把风暴信号顶在窗口里。
         * 网活着（net_alive=true）+ 有源明确答「没货」→ 歌没有，跳过这一首——
         * batch26 原地重试同一首 37 次、停歌 24 分钟就是死在这个形状上。 */
        assert!(
            !judge_net_storm(1, dead_net, true, true),
            "网活着 + 硬结论：歌没有，跳过去，别把歌单堵死"
        );
        /* 形状二：网活着但歌真的没有——源全部**秒答**空地址，串里没有超时。
         * 就算某个源域名 DNS 挂了（风暴信号还在），也照旧跳过这一首，
         * 别让一首死歌把歌单拖死。 */
        let dead_song = "音质 128k: 当前歌曲未找到可播链接：kg-mobile:128k: 酷狗 playInfo 没有返回播放地址；wwwweb:kg:128k: HTTP 410；星海音乐源: 音质 128k 返回了空地址；星澜聚合音源 (StellarWave): 音质 128k 返回了空地址";
        assert!(!judge_net_storm(1, dead_song, true, false));
        assert!(!judge_net_storm(2, dead_song, true, true));
        /* 形状三：只有超时、没有任何硬结论（2026-12-16 13:18 的形状——修好
         * call_handler 上报后三个聚合源全「取链超时」）。
         * · 真断网（net_alive=false）→ 停在原地等网/等重试；
         * · 网活着（net_alive=true）→ **不是断网**，换源 / 往后接，别把整条
         *   队列钉死在一首上（2026-12-18 四脚本全超时误判断网、原地重试不挪窝）。 */
        let all_timeout = "星海音乐源: 音质 flac: 取链超时；星澜聚合音源 (StellarWave): 音质 flac: 取链超时；杰翔聚合音源: 音质 flac: 取链超时";
        assert!(judge_net_storm(1, all_timeout, false, false));
        assert!(!judge_net_storm(1, all_timeout, false, true));
        /* 2026-12-18 实锤串：relay 对 idx=20 全超时，设备级信号还在（死域名刷 DNS），
         * 可同一时刻前台 1 秒就拿到链 → 网活着，绝不能判断网停在原地。 */
        assert!(!judge_net_storm(1, all_timeout, true, true));
        assert!(!judge_net_storm(3, all_timeout, true, true));
        /* 同一串在真断网时（无任何 HTTP 应答）照旧停原地等网 */
        assert!(judge_net_storm(1, all_timeout, true, false));
        /* 形状四：纯网络词（DNS 失败）——老判据：连 3 首才按断网；
         * 但设备级信号在场时不用等 3 首。 */
        let net_err = "星海音乐源: Dns Failed: resolve dns name 'api.xinghai.com:443' failed";
        assert!(!judge_net_storm(1, net_err, false, false));
        assert!(judge_net_storm(3, net_err, false, false));
        assert!(judge_net_storm(1, net_err, true, false));
        /* 12-09 老判据不受影响：storm=false 时连 3 首 + 网络词 */
        assert!(judge_net_storm(
            3,
            "杰翔聚合音源: Connection Failed: Connect error: connection timed out",
            false,
            false
        ));
    }

    /// 硬结论识别（`hard_no_answer`）：轻量源的四种「明确答了没货」都要认，
    /// 且不能被聚合源的「取链超时」片段带偏（12-17 实锤串是混着的）。
    #[test]
    fn hard_no_answer_shapes() {
        assert!(hard_no_answer(
            "轻量音源: 音质 128k: 当前歌曲未找到可播链接：wwwweb:kg:128k: HTTP 410"
        ));
        assert!(hard_no_answer(
            "kg-mobile:128k: 酷狗 playInfo 没有返回播放地址；星海音乐源: 取链超时"
        ));
        assert!(hard_no_answer(
            "same-song:kuwo-direct:128k: 没有找到歌名、歌手和版本一致的备用歌曲"
        ));
        assert!(hard_no_answer("星海音乐源: 音质 128k 返回了空地址"));
        /* 只有超时/网络词 = 没结论，不算硬结论 */
        assert!(!hard_no_answer("星海音乐源: 取链超时；杰翔聚合音源: 取链超时"));
        assert!(!hard_no_answer(
            "星海音乐源: Dns Failed: resolve dns name 'api.xinghai.com:443' failed"
        ));
    }

    /// 混合失败识别：轻量源的硬结论如果和聚合源超时/断网/冷却混在一起，
    /// 不能当成「所有源都确认没货」，否则后台全源异常时会一路吃歌单。
    #[test]
    fn uncertain_no_answer_only_for_mixed_sources() {
        let mixed = "轻量音源（四平台多源并行）: 音质 128k: 当前歌曲未找到可播链接：kg-mobile:128k: 酷狗 playInfo 没有返回播放地址；wwwweb:kg:128k: HTTP 410；星海音乐源: 音质 128k: 取链超时；星澜聚合音源 (StellarWave): 音质 128k: 取链超时；杰翔聚合音源: 音质 128k: 取链超时";
        assert!(uncertain_no_answer(mixed), "硬结论 + 聚合源超时 = 不确定");
        assert!(uncertain_no_answer(
            "轻量音源: 音质 128k 返回了空地址；网易云/星海音乐源: 冷却中（还剩 240s）"
        ));
        assert!(!uncertain_no_answer(
            "轻量音源: 音质 128k: 未找到可播链接：wwwweb:kg:128k: HTTP 410；星海音乐源: 音质 128k 返回了空地址"
        ), "所有源都明确答了没货才算确定");
        assert!(!uncertain_no_answer(
            "星海音乐源: 音质 flac: 取链超时；星澜聚合音源: 音质 flac: 取链超时"
        ), "没有硬结论就走原来的超时处理");
    }

    fn bare_player() -> (Player, std::sync::mpsc::Receiver<Cmd>) {
        let (tx, rx) = std::sync::mpsc::channel();
        (Player { tx, shared: Arc::new(Shared::default()) }, rx)
    }

    #[test]
    fn sleep_stop_survives_snapshot_drain() {
        let (p, _) = bare_player();
        p.shared.sleep_stopped.store(true, Ordering::SeqCst);
        for frame in [p.snapshot(), p.peek()] {
            assert_eq!(frame.end_reason, Some("sleep"));
            assert!(!frame.ended && !frame.want);
        }
    }

    #[test]
    fn interruption_ticket_is_one_shot_and_cancellable() {
        let (p, rx) = bare_player();
        let sh = &p.shared;
        sh.index.store(2, Ordering::SeqCst);
        sh.has_sink.store(true, Ordering::SeqCst);
        sh.want_play.store(true, Ordering::SeqCst);
        sh.played.lock().unwrap().0 = 60.0;
        p.note_interruption(true);
        p.mark_audio_interrupted();
        let ticket = p.take_interruption().unwrap();
        assert!(p.take_interruption().is_none());
        p.pause();
        assert!(!p.recover_interruption(ticket));
        assert!(matches!(rx.try_recv(), Ok(Cmd::Pause { hold: true })));
        p.note_interruption(true);
        assert!(p.take_interruption().is_none());
        sh.want_play.store(true, Ordering::SeqCst);
        p.note_interruption(true);
        let old = p.take_interruption().unwrap();
        p.note_interruption(true);
        assert!(!p.recover_interruption(old));
        let ticket = p.take_interruption().unwrap();
        sh.load_gen.fetch_add(1, Ordering::SeqCst);
        assert!(!p.recover_interruption(ticket));
        p.note_interruption(true);
        let ticket = p.take_interruption().unwrap();
        assert!(p.recover_interruption(ticket));
        assert!(matches!(rx.try_recv(), Ok(Cmd::RebuildStream { start_at: 60.0, .. })));
        p.stop();
        assert!(!sh.can_recover(ticket));
    }

    /// 2026-12-20「播完《主角》就暂停、不续播」的代号守卫：
    /// 被后来操作顶掉的旧 pause / resume / halt 一律丢弃；新的 halt 只发
    /// `HaltForSwitch`（不写用户暂停意图），并把 latest_epoch 抬上去。
    #[test]
    fn epoch_guard_drops_stale_pause_resume_halt() {
        let (p, rx) = bare_player();
        p.shared.latest_epoch.store(5, Ordering::SeqCst);
        p.halt_for_switch(4, "load:ended");
        assert!(rx.try_recv().is_err(), "迟到 halt 不应入队");
        p.pause_with_epoch(4, "toggle:pause");
        assert!(rx.try_recv().is_err(), "迟到 pause 不应入队");
        let _ = p.resume_with_epoch(4, "toggle:play");
        assert!(rx.try_recv().is_err(), "迟到 resume 不应入队");
        assert_eq!(p.shared.latest_epoch.load(Ordering::SeqCst), 5);

        p.halt_for_switch(6, "load:next");
        assert_eq!(p.shared.latest_epoch.load(Ordering::SeqCst), 6);
        match rx.try_recv() {
            Ok(Cmd::HaltForSwitch { duration_hint }) => assert_eq!(duration_hint, 0.0),
            _ => panic!("接受的新 halt 应该发 HaltForSwitch"),
        }

        p.pause_with_epoch(7, "toggle:pause");
        assert_eq!(p.shared.latest_epoch.load(Ordering::SeqCst), 7);
        match rx.try_recv() {
            Ok(Cmd::Pause { hold }) => assert!(hold),
            _ => panic!("接受的新 pause 应该发 Cmd::Pause"),
        }
    }

    /// `load:*` 暂停旧歌时不写用户暂停时间。
    /// 保留 want_play 让新歌接管，旧歌的中断恢复必须取消。
    #[test]
    fn halt_for_switch_keeps_user_intent_untouched() {
        let (p, rx) = bare_player();
        p.shared.want_play.store(true, Ordering::SeqCst);
        p.note_interruption(true);
        p.halt_for_switch(3, "load:ended");
        match rx.try_recv() {
            Ok(Cmd::HaltForSwitch { .. }) => {}
            _ => panic!("应发 HaltForSwitch"),
        }
        assert!(p.shared.want_play.load(Ordering::SeqCst));
        assert!(p.shared.pause_at.lock().unwrap().is_none());
        assert!(p.take_interruption().is_none(), "切歌后不能恢复旧歌");
    }

    /// 2026-12-21 长停根因：系统打断的「让路暂停」（hold=false）不能写成用户暂停。
    /// 它只放下 `want_play`，不写 `pause_at`、不清 `relay_waiting`、不动 `hold_until`，
    /// 这样后台取自愈线程不会被误杀、中断结束后还能续保活；用户真按暂停（hold=true）
    /// 才把等源自愈一并收掉。
    #[test]
    fn yield_pause_keeps_relay_retry_alive() {
        let sh = Shared::default();
        sh.want_play.store(true, Ordering::SeqCst);
        sh.relay_waiting.store(true, Ordering::SeqCst);
        sh.hold_until.store(now_ms() + 60_000, Ordering::SeqCst);
        let until0 = sh.hold_until.load(Ordering::SeqCst);

        apply_pause_intent(&sh, false);
        assert!(!sh.want_play.load(Ordering::SeqCst));
        assert!(sh.pause_at.lock().unwrap().is_none());
        assert!(sh.relay_waiting.load(Ordering::SeqCst));
        assert_eq!(sh.hold_until.load(Ordering::SeqCst), until0);

        apply_pause_intent(&sh, true);
        assert!(!sh.want_play.load(Ordering::SeqCst));
        assert!(sh.pause_at.lock().unwrap().is_some());
        assert!(!sh.relay_waiting.load(Ordering::SeqCst));
        #[cfg(target_os = "ios")]
        assert_eq!(sh.hold_until.load(Ordering::SeqCst), 0);
    }

    /// 代号比较与 Cmd::Play 一致：0 不带代号永远执行；刚重载的宽限窗不比较。
    #[test]
    fn epoch_stale_rules() {
        let sh = Shared::default();
        assert!(!epoch_stale(&sh, 0));
        sh.latest_epoch.store(9, Ordering::SeqCst);
        assert!(epoch_stale(&sh, 8));
        assert!(!epoch_stale(&sh, 9));
        assert!(!epoch_stale(&sh, 10));
        sh.epoch_reset_at.store(now_ms(), Ordering::SeqCst);
        assert!(!epoch_stale(&sh, 1), "重载宽限窗内旧计数不算迟到");
    }

    /// 洛雪歌单酷狗歌只有 `qualitys/_qualitys` 档位 hash：原生 relay 送进音源脚本前
    /// 必须补成洛雪契约的 `_types[quality].hash`，否则脚本拿 128k hash 去要 flac。
    #[test]
    fn raw_for_adds_types_from_lxmc_qualitys() {
        let mut it = item(10);
        it.platform = "kg".into();
        it.raw = Some(serde_json::json!({
            "songmid": "273954831",
            "hash": "395EE564AD41ED861618D69CBFFACB00",
            "qualitys": [
                { "type": "128k", "hash": "395EE564AD41ED861618D69CBFFACB00", "size": "3.90 MiB" },
                { "type": "flac", "hash": "FB4C5194D1B8E4D12E3B4E9F9B2C6D01", "size": "27.36 MiB" }
            ]
        }).to_string());
        let v = raw_for(&it).expect("raw 应可解析");
        assert_eq!(
            v["_types"]["flac"]["hash"].as_str(),
            Some("FB4C5194D1B8E4D12E3B4E9F9B2C6D01")
        );
        assert!(v["_types"]["128k"]["hash"].is_string());
    }

    /// 全部音源都在冷却：受节流快速返回的「全部冷却中」必须按等源处理，
    /// 即使最近有别的 HTTP 应答（net_alive=true）也不能当成歌没有去跳歌。
    #[test]
    fn all_cooling_storm_is_waiting_not_skipping() {
        let err = "全部冷却中（星海音乐源 还剩 12s；星澜聚合音源 (StellarWave) 还剩 20s）";
        assert!(judge_net_storm(1, err, false, true));
        assert!(judge_net_storm(3, err, true, false));
    }

    /// 卡片下标：正常取引擎下标；终态自愈时 `relayed` 指向卡片目标，优先认它。
    #[test]
    fn card_index_prefers_relayed_target() {
        let (p, _rx) = bare_player();
        p.shared.index.store(194, Ordering::SeqCst);
        p.shared.relayed.store(-1, Ordering::SeqCst);
        assert_eq!(p.card_index(), 194);
        p.shared.relay_target.store(202, Ordering::SeqCst);
        p.shared.relayed.store(202, Ordering::SeqCst);
        assert_eq!(p.card_index(), 202);
        /* `state_lite().0` 仍是引擎下标（心跳靠它判断引擎是否换歌），不能改成 relayed */
        assert_eq!(p.state_lite().0, 194);
    }

    /// relay 全失败终态：卡片 / relay_target / relayed 统一到自愈目标，auto 清掉，
    /// 引擎 `index` 保持旧歌（心跳靠它判断引擎是否换歌）。
    #[test]
    fn relay_terminal_aligns_target_without_touching_engine_index() {
        let sh = Shared::default();
        *sh.chain.lock().unwrap() = ChainPayload {
            scripts: vec![],
            cookies: Default::default(),
            items: vec![item(194), item(195)],
            looping: false,
        };
        sh.index.store(194, Ordering::SeqCst);
        sh.relay_target.store(195, Ordering::SeqCst);
        sh.auto.store(193, Ordering::SeqCst);
        sh.relayed.store(-1, Ordering::SeqCst);
        sh.playing.store(true, Ordering::SeqCst);
        let (tx, rx) = std::sync::mpsc::channel();
        let it = settle_relay_terminal(&sh, &tx, 195).expect("终态目标应在原料表里");
        assert_eq!(it.index, 195);
        assert_eq!(sh.relayed.load(Ordering::SeqCst), 195);
        assert_eq!(sh.relay_target.load(Ordering::SeqCst), 195);
        assert_eq!(sh.auto.load(Ordering::SeqCst), -1);
        assert!(!sh.playing.load(Ordering::SeqCst));
        assert_eq!(sh.index.load(Ordering::SeqCst), 194, "引擎下标保持旧歌");
        assert!(matches!(rx.try_recv(), Ok(Cmd::HaltForSwitch { .. })));
    }

    fn chain_payload(items: Vec<ChainItem>) -> ChainPayload {
        ChainPayload {
            scripts: vec![],
            cookies: Default::default(),
            items,
            looping: true,
        }
    }

    #[test]
    fn background_refresh_replaces_only_the_expiring_head() {
        let (p, _) = bare_player();
        let sh = &p.shared;
        p.set_chain(chain_payload(vec![item(5), item(2), item(3)]));
        sh.index.store(5, Ordering::SeqCst);
        sh.playing.store(true, Ordering::SeqCst);
        *sh.duration.lock().unwrap() = 220.0;
        let mut head = pf(2);
        head.id = item(2).id;
        head.at = Instant::now() - Duration::from_secs(450);
        seed(sh, vec![head.clone(), pf(1)], 5);
        let ticket = sh.recovery_ticket();
        let plan = ahead_plan(sh, 5).unwrap();
        assert!(matches!(plan, AheadPlan::Refresh { index: 2, .. }));
        ahead_push(sh, ticket, plan, &item(2), "fresh".into(), 200.0);
        assert_eq!(ahead_plan(sh, 5), None);
        ahead_push(sh, ticket, plan, &item(2), "late".into(), 200.0);
        assert_eq!(take_next_prefetch(sh).unwrap().url.as_deref(), Some("fresh"));
        sh.index.store(2, Ordering::SeqCst);
        assert_eq!(take_next_prefetch(sh).unwrap().index, 1);

        // 文件不受地址寿命影响。暂停或切歌也不能写回之前的取链结果。
        head.path = Some("local.wav".into());
        head.url = None;
        seed(sh, vec![head, pf(1)], 2);
        assert_eq!(ahead_plan(sh, 2), None);
        seed(sh, vec![], 2);
        let ticket = sh.recovery_ticket();
        p.pause();
        ahead_push(sh, ticket, AheadPlan::AppendAfter(2), &item(3), "late".into(), 200.0);
        assert!(sh.prefetch.lock().unwrap().is_empty());
    }

    #[test]
    #[ignore = "需要音频输出，独立运行。无 WebView，仅使用静音 WAV"]
    fn background_audio_continues_without_webview() {
        let p = Player::new().unwrap();
        p.set_background(true);
        let mut files = vec![];
        let mut items = vec![];
        // 非单调的播放顺序，4 由预取接上，跳过缺少原料的 1，2 由原生直接接上。
        for i in [3, 4, 1, 2] {
            let mut it = item(i);
            it.raw = None;
            it.duration = 2.0;
            if i != 1 {
                let wav = std::env::temp_dir().join(format!("sy-bg-{}-{i}.wav", std::process::id()));
                crate::db::tests::write_test_wav(&wav, 44_100, 2);
                it.path = Some(wav.to_string_lossy().into_owned());
                files.push(wav);
            }
            items.push(it);
        }
        let mut next = pf(4);
        next.id = items[1].id.clone();
        next.path = items[1].path.clone();
        next.url = None;
        next.duration = 2.0;
        let first = items[0].path.clone().unwrap();
        p.set_chain(chain_payload(items));
        p.set_prefetch(vec![next], Some(3), 0);
        p.play_from(&first, 3, 2.0, 0.0, true, 1).unwrap();
        let mut order = vec![];
        for _ in 0..150 {
            std::thread::sleep(Duration::from_millis(100));
            let s = p.peek();
            if s.playing && s.position > 0.25 && order.last() != Some(&s.index) {
                order.push(s.index);
                if order.len() == 4 { break; }
            }
        }
        p.stop();
        for wav in files { let _ = std::fs::remove_file(wav); }
        println!("native order: {order:?}");
        assert_eq!(order, [3, 4, 2, 3]);
    }

    fn exhausted_relay(p: &Player, failed: usize, manual: bool, offline: bool) {
        let sh = &p.shared;
        settle_relay_terminal(sh, &p.tx, failed).unwrap();
        let step = RelayStep {
            gen: sh.load_gen.load(Ordering::SeqCst), tries: RELAY_SKIP_MAX,
            dir: Dir::Next, announce: manual,
        };
        relay_recovery::after_failure(sh.clone(), p.tx.clone(), step, offline);
    }

    #[test]
    fn background_relay_uses_late_prefetch_after_four_misses() {
        // 两次曲终都已无预取，回前台补表的 base 是失败目标，并非引擎的旧下标。
        for (cur, failed, next, len) in [(24, 28, 29, 30), (9, 13, 14, 31)] {
            let (p, rx) = bare_player();
            let sh = &p.shared;
            sh.index.store(cur, Ordering::SeqCst);
            sh.want_play.store(true, Ordering::SeqCst);
            p.set_chain(chain_payload((0..len).map(item).collect()));
            exhausted_relay(&p, failed, false, false);
            assert_eq!(sh.relayed.load(Ordering::SeqCst), failed as i64);
            assert!(!sh.ended.load(Ordering::SeqCst));
            let mut ready = pf(next);
            ready.id = item(next).id;
            p.set_prefetch(vec![ready], Some(failed), 0);
            let cmd = rx.recv_timeout(Duration::from_secs(2)).expect("补表后应接歌");
            let Cmd::Play { index, autoplay: true, continuation: Some(ticket), .. } = cmd else {
                panic!("应收到可取消的播放指令")
            };
            assert_eq!(index, next);
            assert!(sh.can_recover(ticket));
            assert!(sh.prefetch.lock().unwrap().is_empty());
            assert_eq!(sh.relayed.load(Ordering::SeqCst), next as i64);
            assert!(rx.try_recv().is_err());
            p.pause();
            assert!(!sh.can_recover(ticket));
            p.stop();
        }
    }

    #[test]
    fn background_relay_ignores_unrelated_or_expired_prefetch() {
        let (p, rx) = bare_player();
        let sh = &p.shared;
        sh.index.store(9, Ordering::SeqCst);
        sh.want_play.store(true, Ordering::SeqCst);
        p.set_chain(chain_payload((9..=16).map(item).collect()));
        exhausted_relay(&p, 13, false, false);
        let mut ready = pf(14);
        ready.id = item(14).id;
        let mut expired = ready.clone();
        expired.at = Instant::now() - PF_URL_TTL;
        let mut distant = pf(16);
        distant.id = item(16).id;
        for (head, base) in [(pf(14), 13), (ready.clone(), 9), (distant, 13), (expired, 13)] {
            p.set_prefetch(vec![head], Some(base), 0);
            assert!(rx.recv_timeout(Duration::from_millis(40)).is_err());
            assert_eq!(sh.relay_target.load(Ordering::SeqCst), 13);
        }
        p.set_prefetch(vec![ready], Some(13), 0);
        assert!(matches!(rx.recv_timeout(Duration::from_secs(2)), Ok(Cmd::Play { index: 14, .. })));
        p.stop();
    }

    #[test]
    fn background_relay_keeps_manual_and_offline_targets() {
        for (manual, offline) in [(true, false), (false, true)] {
            let (p, rx) = bare_player();
            p.shared.index.store(9, Ordering::SeqCst);
            p.shared.want_play.store(true, Ordering::SeqCst);
            p.set_chain(chain_payload((9..=15).map(item).collect()));
            exhausted_relay(&p, 13, manual, offline);
            let mut ready = pf(14);
            ready.id = item(14).id;
            p.set_prefetch(vec![ready], Some(13), 0);
            assert_eq!(p.shared.relay_cursor.load(Ordering::SeqCst), usize::MAX);
            assert!(rx.recv_timeout(Duration::from_millis(60)).is_err());
            assert_eq!(p.peek().relayed, 13);
            p.stop();
        }
    }

    #[test]
    fn background_relay_does_not_revive_cancelled_targets() {
        for cause in ["pause", "stop", "sleep", "interruption", "replace", "pending"] {
            let (p, rx) = bare_player();
            let sh = &p.shared;
            sh.index.store(9, Ordering::SeqCst);
            sh.want_play.store(true, Ordering::SeqCst);
            p.set_chain(chain_payload((9..=15).map(item).collect()));
            exhausted_relay(&p, 13, false, false);
            match cause {
                "pause" => p.pause(),
                "stop" => p.stop(),
                "sleep" => sh.sleep_stopped.store(true, Ordering::SeqCst),
                "interruption" => p.pause_now(),
                "replace" => {
                    let mut other = item(13);
                    other.id = "other".into();
                    p.set_chain(chain_payload(vec![other, item(14)]));
                    assert_eq!(sh.relay_target.load(Ordering::SeqCst), usize::MAX);
                }
                _ => p.set_pending_target(12, 5, true, item(12).id),
            }
            let mut ready = pf(14);
            ready.id = item(14).id;
            p.set_prefetch(vec![ready], Some(13), 0);
            std::thread::sleep(Duration::from_millis(40));
            assert!(!rx.try_iter().any(|cmd| matches!(cmd, Cmd::Play { .. })), "{cause}");
            p.stop();
        }
    }

    #[test]
    #[ignore = "独立音频输出测试。模拟连续取链失败，仅播放临时静音 WAV"]
    fn background_relay_recovers_without_webview_after_four_misses() {
        let p = Player::new().unwrap();
        p.set_background(true);
        let wav = std::env::temp_dir().join(format!("sy-relay-{}.wav", std::process::id()));
        crate::db::tests::write_test_wav(&wav, 44_100, 2);
        let items = (9..=16).map(|i| {
            let mut it = item(i);
            it.raw = None;
            it.duration = 2.0;
            if i >= 15 { it.path = Some(wav.to_string_lossy().into_owned()); }
            it
        }).collect();
        p.set_chain(chain_payload(items));
        let sh = &p.shared;
        sh.index.store(9, Ordering::SeqCst);
        sh.want_play.store(true, Ordering::SeqCst);
        sh.relay_target.store(13, Ordering::SeqCst);
        relay_fail(sh.clone(), p.tx.clone(), 0, RELAY_SKIP_MAX, Dir::Next, false, "未找到可播链接");
        let mut order = vec![];
        for _ in 0..100 {
            std::thread::sleep(Duration::from_millis(100));
            let state = p.peek();
            if state.playing && state.position > 0.25 && order.last() != Some(&state.index) {
                order.push(state.index);
                if order.len() == 2 { break; }
            }
        }
        p.stop();
        let _ = std::fs::remove_file(wav);
        println!("native recovery: {order:?}");
        assert_eq!(order, [15, 16]);
    }

    #[test]
    #[ignore = "独立运行，使用本机回环 HTTP 和静音 WAV，模拟后台取链"]
    fn background_relay_rejects_html_and_plays_next_stream_after_wrap() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let path = std::env::temp_dir().join(format!("sy-relay-http-{}.wav", std::process::id()));
        crate::db::tests::write_test_wav(&path, 44_100, 2);
        let wav = std::fs::read(&path).unwrap();
        std::fs::remove_file(path).unwrap();
        let (sent, requests) = mpsc::channel();
        std::thread::spawn(move || {
            for stream in listener.incoming().take(3) {
                let mut stream = stream.unwrap();
                let mut buf = [0; 2048];
                let n = stream.read(&mut buf).unwrap();
                let first = buf[..n].starts_with(b"GET /m29 ");
                let (mime, body): (_, &[u8]) = if first {
                    ("text/html", b"<html>unavailable</html>")
                } else {
                    assert!(buf[..n].starts_with(b"GET /m0 "));
                    ("audio/wav", &wav)
                };
                sent.send(mime).unwrap();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).unwrap();
                let _ = stream.write_all(body);
            }
        });
        let p = Player::new().unwrap();
        p.set_background(true);
        p.set_host(Arc::new(crate::srchost::ScriptHost::new()));
        let mut chain = chain_payload((0..30).map(item).collect());
        chain.items[0].duration = 2.0;
        chain.scripts.push(crate::srchost::ChainSource {
            name: "loopback".into(),
            code: format!(r#"
                lx.on('request', p => Promise.resolve('http://{addr}/' + p.info.musicInfo.songmid))
                lx.send('inited', {{sources: {{tx: {{qualitys: ['320k']}}}}}})
            "#),
        });
        p.set_chain(chain);
        p.shared.index.store(24, Ordering::SeqCst);
        p.shared.want_play.store(true, Ordering::SeqCst);
        crate::srchost::HTTP_OK_AT.store(now_ms(), Ordering::SeqCst);
        exhausted_relay(&p, 28, false, false);
        let mut played = false;
        for _ in 0..80 {
            std::thread::sleep(Duration::from_millis(100));
            let s = p.peek();
            if s.playing && s.index == 0 && s.position > 0.25 {
                played = true;
                break;
            }
        }
        p.stop();
        assert_eq!(requests.try_iter().collect::<Vec<_>>(), ["text/html", "audio/wav", "audio/wav"]);
        assert!(played);
    }

    #[test]
    fn background_relay_skips_unavailable_items_in_queue_order() {
        let (p, rx) = bare_player();
        let sh = &p.shared;
        sh.index.store(7, Ordering::SeqCst);
        sh.want_play.store(true, Ordering::SeqCst);
        sh.app_bg.store(true, Ordering::SeqCst);
        let mut missing = item(1);
        missing.raw = None;
        let mut local = item(2);
        local.path = Some(std::env::current_exe().unwrap().to_string_lossy().into_owned());
        p.set_chain(chain_payload(vec![item(7), missing, item(4), local]));
        // 无 WebView、无脚本，前两首不可用，第三首是本地文件。只核对命令，不解码。
        assert!(relay_next(sh, &p.tx));
        assert!(matches!(rx.try_recv(), Ok(Cmd::Play { index: 2, autoplay: true, .. })));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn background_prefetch_follows_relay_after_the_old_queue_is_empty() {
        let (p, _) = bare_player();
        let sh = &p.shared;
        sh.index.store(8, Ordering::SeqCst);
        seed(sh, vec![pf(3)], 8);
        assert_eq!(take_next_prefetch(sh).unwrap().index, 3);
        // 3 播完后预取表耗尽，原生接到了 6。此后新补的 0 必须从 6 起算。
        sh.index.store(6, Ordering::SeqCst);
        sh.playing.store(true, Ordering::SeqCst);
        p.set_chain(chain_payload(vec![item(8), item(3), item(6), item(0)]));
        ahead_push(sh, sh.recovery_ticket(), ahead_plan(sh, 6).unwrap(), &item(0), "test".into(), 200.0);
        assert_eq!(take_next_prefetch(sh).map(|p| p.index), Some(0));
    }

    /// 前端在线取链前点名 pending：want=true 要把暂停态一并纠正成「要播」，
    /// 清掉 pause_at / pause_hold_until / hold_spent，重置旧的 relay 旧账；
    /// 迟到的旧 epoch 点名不能覆盖新的。
    #[test]
    fn set_pending_with_want_fixes_paused_state() {
        let (p, _rx) = bare_player();
        let sh = &p.shared;
        sh.pause_at.lock().unwrap().replace(Instant::now());
        sh.pause_hold_until.store(now_ms() + 60_000, Ordering::SeqCst);
        sh.hold_spent.store(true, Ordering::SeqCst);
        sh.want_play.store(false, Ordering::SeqCst);
        sh.relay_target.store(3, Ordering::SeqCst);
        sh.relay_cursor.store(3, Ordering::SeqCst);
        sh.relay_rounds.store(4, Ordering::SeqCst);
        sh.relay_waiting.store(true, Ordering::SeqCst);
        sh.auto.store(2, Ordering::SeqCst);
        sh.relayed.store(2, Ordering::SeqCst);
        let gen0 = sh.load_gen.load(Ordering::SeqCst);

        p.set_pending_target(0, 7, true, "tx_0".into());
        assert_eq!(sh.pending_target.load(Ordering::SeqCst), 0);
        assert!(sh.pending_want.load(Ordering::SeqCst));
        assert!(sh.want_play.load(Ordering::SeqCst));
        assert!(sh.pause_at.lock().unwrap().is_none());
        assert_eq!(sh.pause_hold_until.load(Ordering::SeqCst), 0);
        assert!(!sh.hold_spent.load(Ordering::SeqCst));
        assert!(!sh.relay_waiting.load(Ordering::SeqCst));
        assert_eq!(sh.relay_target.load(Ordering::SeqCst), usize::MAX);
        assert_eq!(sh.relay_cursor.load(Ordering::SeqCst), usize::MAX);
        assert_eq!(sh.relay_rounds.load(Ordering::SeqCst), 0);
        assert_eq!(sh.auto.load(Ordering::SeqCst), -1);
        assert_eq!(sh.relayed.load(Ordering::SeqCst), -1);
        assert!(sh.load_gen.load(Ordering::SeqCst) > gen0);
        assert_eq!(sh.latest_epoch.load(Ordering::SeqCst), 7);

        /* 迟到的旧代号点名：整条忽略，不能把新目标/新意图改掉 */
        p.set_pending_target(9, 6, false, "tx_9".into());
        assert_eq!(sh.pending_target.load(Ordering::SeqCst), 0);
        assert!(sh.pending_want.load(Ordering::SeqCst));
    }

    /// want=false（暂停态预加载 / 恢复 noAuto）只记目标，不替用户解暂停锁。
    #[test]
    fn set_pending_without_want_keeps_pause_lock() {
        let (p, _rx) = bare_player();
        let sh = &p.shared;
        sh.pause_at.lock().unwrap().replace(Instant::now());
        sh.want_play.store(false, Ordering::SeqCst);
        p.set_pending_target(2, 1, false, "tx_2".into());
        assert_eq!(sh.pending_target.load(Ordering::SeqCst), 2);
        assert!(!sh.pending_want.load(Ordering::SeqCst));
        assert!(sh.pause_at.lock().unwrap().is_some());
        assert!(!sh.want_play.load(Ordering::SeqCst));
    }

    /// 用户暂停（hold=true）清 pending；让路暂停（hold=false）保留 pending 但
    /// `want_play=false`，后台 tick 不会被它重新抢回焦点。
    #[test]
    fn pause_intent_pending_rules() {
        let (p, _rx) = bare_player();
        let sh = &p.shared;
        p.set_pending_target(0, 3, true, "tx_0".into());
        apply_pause_intent(sh, false);
        assert_eq!(sh.pending_target.load(Ordering::SeqCst), 0, "让路不清 pending");
        assert!(sh.pending_want.load(Ordering::SeqCst));
        assert!(!sh.want_play.load(Ordering::SeqCst));
        assert!(sh.pause_at.lock().unwrap().is_none());

        apply_pause_intent(sh, true);
        assert_eq!(sh.pending_target.load(Ordering::SeqCst), usize::MAX);
        assert!(!sh.pending_want.load(Ordering::SeqCst));
        assert!(sh.pause_at.lock().unwrap().is_some());
    }

    /// 前台 `play_url` 到达：清 pending、作废在飞 relay（抬 load_gen），
    /// 并且旧代号（迟到）那条一个副作用都不许有。
    #[test]
    fn frontend_play_clears_pending_and_stale_play_hurts_nothing() {
        let (p, rx) = bare_player();
        let sh = &p.shared;
        p.set_pending_target(0, 5, true, "tx_0".into());
        let gen0 = sh.load_gen.load(Ordering::SeqCst);
        p.play_url("https://example.invalid/a.mp3", 0, 200.0, 0.0, true, 5)
            .expect("入队成功");
        assert!(matches!(rx.try_recv(), Ok(Cmd::Play { index: 0, .. })));
        assert_eq!(sh.pending_target.load(Ordering::SeqCst), usize::MAX);
        assert!(!sh.pending_want.load(Ordering::SeqCst));
        assert!(sh.load_gen.load(Ordering::SeqCst) > gen0, "前台 Play 作废在飞 relay");
        assert_eq!(sh.relay_target.load(Ordering::SeqCst), usize::MAX);

        p.set_pending_target(1, 9, true, "tx_1".into());
        let gen1 = sh.load_gen.load(Ordering::SeqCst);
        p.play_url("https://example.invalid/old.mp3", 0, 100.0, 0.0, true, 8)
            .expect("迟到旧 Play 被静默忽略");
        assert!(rx.try_recv().is_err(), "迟到旧 Play 不该入队");
        assert_eq!(sh.pending_target.load(Ordering::SeqCst), 1, "新 pending 不受旧 Play 影响");
        assert_eq!(sh.load_gen.load(Ordering::SeqCst), gen1);
    }

    /// `HaltForSwitch` 只是换歌前按住旧歌：不写暂停、不清 pending。
    #[test]
    fn halt_for_switch_keeps_pending() {
        let (p, rx) = bare_player();
        p.set_pending_target(0, 2, true, "tx_0".into());
        p.halt_for_switch(3, "load:list");
        assert!(matches!(rx.try_recv(), Ok(Cmd::HaltForSwitch { .. })));
        assert_eq!(p.shared.pending_target.load(Ordering::SeqCst), 0);
        assert!(p.shared.pending_want.load(Ordering::SeqCst));
    }

    /// `set_chain` 的 pending 生命周期：
    /// 空链保留；同内容重复推送（8061/8064）原样保留（含在飞 relay）；
    /// 新链含 pending 下标/曲目保留；不含或同下标换歌则作废。
    #[test]
    fn set_chain_preserves_or_invalidates_pending() {
        let (p, _rx) = bare_player();
        let sh = &p.shared;
        p.set_pending_target(0, 4, true, "tx_0".into());

        /* 空链：保留 pending 等新链 */
        p.set_chain(chain_payload(vec![]));
        assert_eq!(sh.pending_target.load(Ordering::SeqCst), 0);

        /* 新链包含目标：保留；并让在飞 relay 存活 */
        let c1 = chain_payload(vec![item(0), item(1), item(2)]);
        p.set_chain(c1.clone());
        assert_eq!(sh.pending_target.load(Ordering::SeqCst), 0);
        sh.relay_target.store(0, Ordering::SeqCst);
        sh.relay_inflight.store(1, Ordering::SeqCst);
        sh.relay_rounds.store(2, Ordering::SeqCst);
        sh.relay_cursor.store(0, Ordering::SeqCst);
        let gen = sh.load_gen.load(Ordering::SeqCst);

        /* 同内容重复推：pending / relay_target / 在飞计数 / 游标全保留 */
        p.set_chain(c1);
        assert_eq!(sh.pending_target.load(Ordering::SeqCst), 0);
        assert_eq!(sh.relay_target.load(Ordering::SeqCst), 0);
        assert_eq!(sh.relay_inflight.load(Ordering::SeqCst), 1);
        assert_eq!(sh.relay_cursor.load(Ordering::SeqCst), 0);
        assert_eq!(sh.relay_rounds.load(Ordering::SeqCst), 2);
        assert_eq!(sh.load_gen.load(Ordering::SeqCst), gen);

        /* 新链不含目标下标：pending 与挂起 relay 都作废，在飞 relay 被 gen 作废 */
        p.set_chain(chain_payload(vec![item(5), item(6)]));
        assert_eq!(sh.pending_target.load(Ordering::SeqCst), usize::MAX);
        assert_eq!(sh.relay_target.load(Ordering::SeqCst), usize::MAX);
        /* 在飞计数由取链线程的 RelayGuard 自己回落；这里被抬高的 load_gen 让它回来即丢 */
        assert!(sh.load_gen.load(Ordering::SeqCst) > gen);
        sh.relay_inflight.store(0, Ordering::SeqCst);

        /* 同下标但换了曲目（同 index 不同 id）也要作废 */
        p.set_pending_target(0, 5, true, "tx_0".into());
        let mut other = item(0);
        other.id = "tx_other".into();
        p.set_chain(chain_payload(vec![other, item(1)]));
        assert_eq!(sh.pending_target.load(Ordering::SeqCst), usize::MAX);
    }

    /// 后台 pending 触发条件：满足时按目标调 relay 并清 pending；链未就绪时
    /// 保留 pending 且节流重试；任何前置条件不满足都不动。
    #[test]
    fn pending_background_takeover() {
        /* 链未就绪：返回 false，pending 保留，写节流时刻 */
        let (p, rx) = bare_player();
        let sh = p.shared.clone();
        sh.pending_target.store(0, Ordering::SeqCst);
        sh.pending_want.store(true, Ordering::SeqCst);
        sh.want_play.store(true, Ordering::SeqCst);
        sh.app_bg.store(true, Ordering::SeqCst);
        assert!(!try_pending_relay(&sh, &p.tx, true));
        assert_eq!(sh.pending_target.load(Ordering::SeqCst), 0);
        assert!(sh.pending_try_at.load(Ordering::SeqCst) > now_ms());
        assert!(rx.try_recv().is_err());

        /* 节流窗口内：不重复打印/尝试 */
        assert!(!try_pending_relay(&sh, &p.tx, true));

        /* 前置条件逐个否定 */
        sh.pending_try_at.store(0, Ordering::SeqCst);
        sh.pending_want.store(false, Ordering::SeqCst);
        assert!(!try_pending_relay(&sh, &p.tx, true));
        sh.pending_want.store(true, Ordering::SeqCst);
        sh.want_play.store(false, Ordering::SeqCst);
        assert!(!try_pending_relay(&sh, &p.tx, true));
        sh.want_play.store(true, Ordering::SeqCst);
        sh.playing.store(true, Ordering::SeqCst);
        assert!(!try_pending_relay(&sh, &p.tx, true));
        sh.playing.store(false, Ordering::SeqCst);
        sh.app_bg.store(false, Ordering::SeqCst);
        assert!(!try_pending_relay(&sh, &p.tx, true));
        sh.app_bg.store(true, Ordering::SeqCst);
        sh.pause_at.lock().unwrap().replace(Instant::now());
        assert!(!try_pending_relay(&sh, &p.tx, true));
        *sh.pause_at.lock().unwrap() = None;

        /* 链路就绪：用 recent_src 现成地址，relay(ready) 直接发 Play 并交棒 */
        *sh.chain.lock().unwrap() = chain_payload(vec![item(0), item(1)]);
        sh.recent_src
            .lock()
            .unwrap()
            .push((0, TrackSrc::Url("https://example.invalid/a.mp3".into())));
        sh.pending_try_at.store(0, Ordering::SeqCst);
        assert!(try_pending_relay(&sh, &p.tx, true));
        assert_eq!(sh.pending_target.load(Ordering::SeqCst), usize::MAX);
        assert_eq!(sh.relay_target.load(Ordering::SeqCst), 0);
        assert!(matches!(rx.try_recv(), Ok(Cmd::HaltForSwitch { .. })));
        assert!(matches!(rx.try_recv(), Ok(Cmd::Play { index: 0, .. })));
    }

    /// `resume()`/`stop()`/`clear_pending_target` 的 pending 收口。
    #[test]
    fn stop_and_queue_reset_clear_pending() {
        let (p, rx) = bare_player();
        let sh = &p.shared;
        p.set_pending_target(0, 3, true, "tx_0".into());
        p.stop();
        assert_eq!(sh.pending_target.load(Ordering::SeqCst), usize::MAX);
        assert_eq!(sh.relay_target.load(Ordering::SeqCst), usize::MAX);
        assert!(matches!(rx.try_recv(), Ok(Cmd::Stop)));

        p.set_pending_target(1, 4, true, "tx_1".into());
        sh.relay_target.store(1, Ordering::SeqCst);
        p.clear_pending_target(true);
        assert_eq!(sh.pending_target.load(Ordering::SeqCst), usize::MAX);
        assert_eq!(sh.relay_target.load(Ordering::SeqCst), usize::MAX);
        assert!(!sh.relay_waiting.load(Ordering::SeqCst));
    }
}
