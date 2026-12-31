import type { QueueState } from '@shuyin/core'

/** 随机播放的下标可升可降，优先采纳正在播放的实际下标。 */
export function playbackIndex(shuffle: boolean, playing: boolean, relay: number, auto: number, index: number) {
  if (relay >= 0) return relay
  if (shuffle) return playing && index >= 0 ? index : auto >= 0 ? auto : index
  return Math.max(auto, index)
}

export function cacheLabel(source: string) {
  // 缓存索引存的是「平台/音源」，音源名本身也可能带斜杠。
  const name = source.slice(source.indexOf('/') + 1).trim()
  return name ? `${name} · 缓存` : '本地缓存'
}

/** 原生可能先宣布接歌目标，随后才切换播放器。旧曲的路径不能用于新曲。 */
export function playbackSource(frame: {
  index?: number
  trackUrl?: string | null
  track_url?: string | null
  trackPath?: string | null
  track_path?: string | null
}, index: number) {
  if (frame.index !== index) return null
  const url = frame.trackUrl || frame.track_url
  if (url) return { src: url, cached: false }
  const path = frame.trackPath || frame.track_path
  return path ? { src: path, cached: !/^https?:/i.test(path) } : null
}

/** 事件和轮询共用同一条曲末追平规则。换歌时上一首的尾帧可能仍在，须核对时长。 */
export function tailCatchUpIndex(
  q: QueueState,
  p: { index?: number; playing?: boolean; position?: number; duration?: number },
): number | null {
  const at = p.index ?? -1
  if (!Number.isInteger(at) || at < 0 || at === q.index || at >= q.queue.length || p.playing) return null
  if (at < q.index && q.repeat !== 'shuffle') return null
  const dur = p.duration ?? 0
  const expected = q.queue[at]?.duration
  if (!(dur > 0) || (p.position ?? 0) < dur - 3 || !(expected > 0)) return null
  return Math.abs(expected - dur) <= 5 ? at : null
}

/** Android 正常曲终、没有原生下一首时会释放焦点，此时 want 也会变成 false。 */
export function canAdvance(
  frame: { index?: number; want?: boolean; endReason?: 'natural' | 'sleep' },
  cancelled: boolean,
  pendingIndex: number | null = null,
): boolean {
  // 切歌尚未确认时，旧曲的结束帧不能打断新加载，哪怕两首歌的时长一样。
  if (pendingIndex != null && frame.index !== pendingIndex) return false
  return !cancelled && frame.endReason !== 'sleep' &&
    (frame.want !== false || frame.endReason === 'natural')
}

/** 已知整曲时长时，开头几秒的断流也要进入限次恢复。 */
export function earlyEnd(position: number, duration: number): boolean {
  return duration > 45 && position >= 0 && position + 15 < duration
}

/** 等下一首超时时，上一首停在曲尾的进度不能证明下一首加载成功。 */
export function shouldRecoverLoadTimeout(
  frame: { index: number; playing: boolean; position: number; want?: boolean; pending?: number; endReason?: 'natural' | 'sleep' },
  target: number,
): boolean {
  if (frame.playing || frame.endReason === 'sleep') return false
  // 原生暂停会撤销待播目标。Android 自然结束也会释放焦点，但仍应继续接歌。
  if (frame.want === false && frame.endReason !== 'natural') return false
  if (frame.pending === target || frame.index !== target) return true
  return frame.position <= 1
}

/** Load failures may skip to the next queue item unless the failure is network-wide
 * or the user asked to remain paused. The caller handles already-failed items and
 * stops only after a full queue pass. */
export function canAutoSkipLoadFailure(opts: {
  network: boolean
  restoring: boolean
  cancelled: boolean
  queueLength: number
  hasNext: boolean
}): boolean {
  return !opts.network && !opts.restoring && !opts.cancelled &&
    opts.queueLength > 1 && opts.hasNext
}

// Doze 可能只冻结了现有连接，网络恢复时既没有切换网卡，也没有 online 事件。
export function networkRetryDelay(android: boolean, attempts: number): number {
  if (attempts < 2) return 6000
  return android ? [25_000, 60_000, 120_000][attempts - 2] ?? Infinity : Infinity
}

/** 原生按 FIFO 消费。单首取链失败时跳过该曲目，继续交付后面的可播曲目，
 * 这样移动端息屏后仍有机会自动接上下一首。 */
export async function publishPrefetch<T, R>(
  plan: readonly T[],
  current: () => boolean,
  resolve: (item: T) => Promise<R | null>,
  send: (prefix: R[], previous: number) => Promise<unknown>,
): Promise<number> {
  const ready: R[] = []
  for (const item of plan) {
    if (!current()) break
    const result = await resolve(item)
    if (!current()) break
    if (result == null) continue
    const prefix = [...ready, result]
    try {
      await send(prefix, ready.length)
    } catch {
      break
    }
    ready.push(result)
  }
  return ready.length
}
