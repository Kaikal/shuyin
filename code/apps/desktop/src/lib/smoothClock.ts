import { useLayoutEffect, useReducer, useRef } from 'react'
import type { LyricLine, LyricsDoc } from '@shuyin/core'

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

/** 普通 LRC 的估算不能超过下一句起点，长间奏仍封顶。 */
export function lineSpan(chars: number, lineStart: number, nextTime: number, duration: number): number {
  const est = Math.min(8, Math.max(2, chars * 0.34))
  const gap = nextTime > lineStart ? nextTime - lineStart : (duration > lineStart ? duration - lineStart : 0)
  return gap > 0 ? Math.min(gap, est * 2.4) : est
}

/** 根据当前行标注精度，避免把所有平台歌词都误标为 lrclib。 */
export function lyricTimingLabel(doc: LyricsDoc | null, index: number): string {
  const line = doc?.lines[Math.max(0, index)]
  if (!doc || !line) return ''
  const source = doc.provider || { lrc: '本地 .lrc', embedded: '内嵌歌词', online: '在线歌词', none: '歌词' }[doc.source]
  const timing = line.time < 0 ? '无时间轴' : line.words?.length ? '逐字时间' : '按行估算'
  return source + ' · ' + timing
}

/** 已唱完的字数 + 当前字的小数进度。停顿时固定在上一个字的末尾，跳播可直接重算。 */
export function wordPosition(line: LyricLine, t: number, span: number): number {
  const words = line.words!
  let lo = 0
  let hi = words.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (words[mid].start <= t) lo = mid + 1
    else hi = mid
  }
  if (!lo) return 0
  const word = words[lo - 1]
  const lineEnd = line.time + span
  const end = word.end ?? words[lo]?.start ?? (lineEnd > word.start ? lineEnd : word.start + 0.34)
  return t >= end ? lo : lo - 1 + (t - word.start) / (end - word.start)
}

export function lyricProgress(line: LyricLine, t: number, span: number, stops?: number[]): number {
  if (line.time < 0) return 0
  const words = line.words
  if (!words?.length) {
    const length = Math.min(span, line.estimatedDuration ?? span)
    return Math.min(1, Math.max(0, (t - line.time) / length))
  }
  const pos = wordPosition(line, t, span)
  const i = Math.floor(pos)
  if (i === words.length) return 1
  const boundary = (n: number) => stops?.[n] ?? words[n].endIndex / line.text.length
  const prev = i ? boundary(i - 1) : 0
  return prev + (boundary(i) - prev) * (pos - i)
}

/** 中英混排和变宽字体不能按字数切像素。只在换句、字号或窗口变化时测量。 */
export function useLyricPaint(
  fill: { current: HTMLElement | null }, line: LyricLine | undefined, span: number,
) {
  const stops = useRef<number[] | undefined>(undefined)
  useLayoutEffect(() => {
    stops.current = undefined
    const el = fill.current
    const node = el?.firstChild
    const words = line?.words
    if (!el || !node || !words?.length || node.textContent !== line?.text) return
    const measure = () => {
      const box = el.getBoundingClientRect()
      if (!box.width) return
      const range = document.createRange()
      range.setStart(node, 0)
      stops.current = words.map(({ endIndex }) => {
        range.setEnd(node, endIndex)
        return Math.min(1, Math.max(0, (range.getBoundingClientRect().right - box.left) / box.width))
      })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [fill, line])
  return (t: number, text?: HTMLElement | null, overflow?: number) => {
    if (line) paintLyric(fill.current, lyricProgress(line, t, span, stops.current), text, overflow)
  }
}
