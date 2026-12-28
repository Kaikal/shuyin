/** Android 正常曲终、没有原生下一首时会释放焦点，此时 want 也会变成 false。 */
export function canAdvance(
  frame: { want?: boolean; endReason?: 'natural' | 'sleep' },
  cancelled: boolean,
): boolean {
  return !cancelled && frame.endReason !== 'sleep' &&
    (frame.want !== false || frame.endReason === 'natural')
}

/** 已知整曲时长时，开头几秒的断流也要进入限次恢复。 */
export function earlyEnd(position: number, duration: number): boolean {
  return duration > 45 && position >= 0 && position + 15 < duration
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
