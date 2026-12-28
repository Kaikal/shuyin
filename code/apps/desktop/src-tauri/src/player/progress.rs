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
}

impl OutputWatch {
    /// 重建后重新采基线，保留本次播放已尝试的次数。
    pub(super) fn suspend(&mut self) {
        self.last = None;
    }

    pub(super) fn stalled(&mut self, output: Duration, media: f64, now: Instant) -> bool {
        let Some((prev, valid, since)) = self.last else {
            self.last = Some((output, media, now));
            return false;
        };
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
    fn pause_and_seek_reset_baseline() {
        let mut watch = OutputWatch::default();
        let now = Instant::now();
        assert!(!watch.stalled(Duration::ZERO, 0.0, now));
        watch.suspend();
        assert!(!watch.stalled(Duration::ZERO, 0.0, now + Duration::from_secs(80)));
        assert!(!watch.stalled(Duration::from_secs(5), 5.0, now + Duration::from_secs(88)));
    }
}
