use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// 每个解码器独立计数。旧输出尚未销毁时也写不到新曲目的位置。
pub(super) struct MediaClock {
    rate: f64,
    samples: u64,
    published: Arc<AtomicU64>,
}

impl MediaClock {
    pub(super) fn new(rate: u32, channels: u16) -> Self {
        Self {
            rate: f64::from(rate) * f64::from(channels),
            samples: 0,
            published: Arc::new(AtomicU64::new(0)),
        }
    }

    pub(super) fn reader(&self) -> Arc<AtomicU64> {
        self.published.clone()
    }

    /// 只计解码器交付的样本，包括录音中的静音，不计欠载时填充的样本。
    #[inline]
    pub(super) fn consume(&mut self, block_end: bool) {
        self.samples += 1;
        if block_end || self.samples % 256 == 0 {
            self.publish();
        }
    }

    pub(super) fn seek(&mut self, pos: Duration) {
        self.samples = (pos.as_secs_f64() * self.rate).round() as u64;
        self.publish();
    }

    fn publish(&self) {
        let seconds = self.samples as f64 / self.rate;
        self.published.store(seconds.to_bits(), Ordering::Relaxed);
    }
}

#[derive(Default)]
pub(super) struct OutputWatch {
    last: Option<(Duration, f64, Instant)>,
    attempted: bool,
    recovery_start: Option<(Duration, f64)>,
}

impl OutputWatch {
    /// 重建后重新采基线，保留本次播放已尝试的次数。
    pub(super) fn suspend(&mut self) {
        self.last = None;
        self.recovery_start = None;
    }

    pub(super) fn stalled(&mut self, output: Duration, media: f64, now: Instant) -> bool {
        let Some((prev, valid, since)) = self.last else {
            self.last = Some((output, media, now));
            return false;
        };
        // 同一首可能经历多次独立的设备停顿。重建后要求输出和有效音频均持续
        // 前进至少 5 秒才允许下一次恢复，避免一直无声时重复重建设备。
        if self.attempted {
            if output < prev || media < valid || now.duration_since(since) > Duration::from_secs(1) {
                self.recovery_start = None;
            } else if output > prev && media > valid {
                let (out, pos) = *self.recovery_start.get_or_insert((prev, valid));
                if output.saturating_sub(out) >= Duration::from_secs(5) && media - pos >= 5.0 {
                    self.attempted = false;
                    self.recovery_start = None;
                }
            }
        }
        if output != prev || media != valid {
            // 输出还在吐静音时交给 PrefetchSource 的 12 秒断流处理。
            self.last = Some((output, media, now));
            return false;
        }
        if self.attempted || now.duration_since(since) < Duration::from_secs(8) {
            return false;
        }
        self.attempted = true;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filler_does_not_advance_media_or_restart_output() {
        let mut clock = MediaClock::new(48_000, 2);
        let read = clock.reader();
        clock.seek(Duration::from_secs(60));
        let mut watch = OutputWatch::default();
        let now = Instant::now();
        for i in 0..=80 {
            let elapsed = Duration::from_millis(150 * i);
            let pos = f64::from_bits(read.load(Ordering::Relaxed));
            assert_eq!(pos, 60.0);
            assert!(!watch.stalled(elapsed, pos, now + elapsed));
        }
        for i in 1..=96_000 {
            clock.consume(i == 96_000);
        }
        assert_eq!(f64::from_bits(read.load(Ordering::Relaxed)), 61.0);
        clock.seek(Duration::from_secs(3));
        assert_eq!(f64::from_bits(read.load(Ordering::Relaxed)), 3.0);
    }

    #[test]
    fn stalled_output_rebuilds_once_even_if_rebuild_stalls() {
        let mut watch = OutputWatch::default();
        let now = Instant::now();
        let pos = Duration::from_secs(60);
        let mut attempts = vec![];
        for i in 0..=400 {
            if watch.stalled(pos, 60.0, now + Duration::from_millis(150 * i)) {
                attempts.push(i);
                watch.suspend();
            }
        }
        assert_eq!(attempts, [54]);
    }

    #[test]
    fn a_second_independent_stall_can_recover_after_real_playback() {
        let mut watch = OutputWatch::default();
        let now = Instant::now();
        let mut tick = |t, output, media| watch.stalled(
            Duration::from_secs(output), media, now + Duration::from_secs(t),
        );
        assert!(!tick(0, 0, 0.0));
        assert!(tick(8, 0, 0.0));
        for t in 9..=15 { assert!(!tick(t, t - 8, 0.0)); }
        assert!(!tick(23, 7, 0.0));
        for t in 24..=30 { assert!(!tick(t, t - 16, (t - 23) as f64)); }
        assert!(tick(38, 14, 7.0));
        assert!(!tick(50, 14, 7.0));
    }

    #[test]
    fn pause_and_seek_reset_baseline() {
        let mut watch = OutputWatch::default();
        let now = Instant::now();
        assert!(!watch.stalled(Duration::ZERO, 0.0, now));
        watch.suspend();
        assert!(!watch.stalled(Duration::ZERO, 0.0, now + Duration::from_secs(80)));
        assert!(!watch.stalled(Duration::from_secs(5), 5.0, now + Duration::from_secs(88)));
    }
}
