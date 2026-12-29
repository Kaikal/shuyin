import { useLayoutEffect, useReducer, useRef } from 'react'

/** 主窗口按半秒合并进度，允许偶尔漏一帧，断流后停止外推。 */
const STALE_MS = 1100
const CORRECTION_MS = 500
const SEEK_THRESHOLD = 0.2

interface Clock {
  raw: number
  playing: boolean
  at: number
  offset: number
}

export function timeAt(clock: Clock, now: number): number {
  if (!clock.playing) return clock.raw
  const elapsed = Math.max(0, Math.min(STALE_MS, now - clock.at))
  // 在半秒内平摊快照误差。最大校正量小于窗口长度，慢速追平时也不会倒退。
  return clock.raw + elapsed / 1000 + clock.offset * Math.max(0, 1 - elapsed / CORRECTION_MS)
}

export function syncClock(prev: Clock | null, raw: number, playing: boolean, now: number): Clock {
  if (prev && prev.raw === raw && prev.playing === playing) return prev
  const drift = prev && prev.playing && playing && raw > prev.raw && now - prev.at < STALE_MS
    ? timeAt(prev, now) - raw : 0
  return { raw, playing, at: now, offset: Math.abs(drift) < SEEK_THRESHOLD ? drift : 0 }
}

export function useLyricClock(raw: number, playing: boolean) {
  const last = useRef<Clock | null>(null)
  const now = performance.now()
  const clock = syncClock(last.current, raw, playing, now)
  useLayoutEffect(() => { last.current = clock }, [clock])
  return { clock, time: timeAt(clock, now) }
}

/**
 * 换行、换字或倒数变化时返回 true，交给 React 更新结构。
 * 其余帧只画当前句。每次提交先同步首帧，暂停、跳播也不需要等下一次快照。
 */
export function useLyricFrames(clock: Clock, visible: boolean, draw: (time: number) => boolean | void) {
  const [, refresh] = useReducer((n: number) => n + 1, 0)
  useLayoutEffect(() => {
    if (!visible) return
    let frame = 0
    const tick = () => {
      const now = performance.now()
      if (draw(timeAt(clock, now))) {
        refresh()
        return
      }
      if (clock.playing && now - clock.at < STALE_MS) frame = requestAnimationFrame(tick)
    }
    tick()
    return () => cancelAnimationFrame(frame)
  })
}

/** 仅修改当前行的裁切和位移，不在整首歌词的祖先上更新继承属性。 */
export function paintLyric(fill: HTMLElement | null, ratio: number, text?: HTMLElement | null, overflow = 0) {
  const progress = Math.max(0, Math.min(1, ratio))
  if (fill) fill.style.clipPath = `inset(0 ${(1 - progress) * 100}% 0 0)`
  if (text && (overflow > 0 || text.style.transform)) {
    text.style.transform = overflow > 0 ? `translateX(${-overflow * progress}px)` : ''
  }
}

/** 从小到大的时间轴里找「最后一个 time <= t」的下标，没有就 -1 */
export function indexAt(lines: { time: number }[], t: number, lead = 0.05): number {
  let lo = 0
  let hi = lines.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid].time <= t + lead) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return ans
}

/**
 * 一句话「应该唱多久」：LRC 只给整行时间，字与字之间按字数均分。
 * 正常一句按 0.34s/字 估（夹在 2~8 秒），实际间隔夹在「估值 ~ 2.4 倍」之间：
 * 下一句离得近就唱满整段，隔得太远（长间奏）也不会一路慢慢爬到天荒地老。
 *
 * 主窗口、桌面歌词窗口都用这一个公式算，两边的染色才不会对不上。
 */
export function lineSpan(chars: number, lineStart: number, nextTime: number, duration: number): number {
  const est = Math.min(8, Math.max(2, chars * 0.34))
  const gap = nextTime > lineStart ? nextTime - lineStart : (duration > lineStart ? duration - lineStart : 0)
  return gap > 0 ? Math.min(Math.max(gap, est), est * 2.4) : est
}
