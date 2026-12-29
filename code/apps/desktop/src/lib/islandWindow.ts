export type IslandMode = 'peek' | 'pinned' | 'expanded'

export interface IslandSeek {
  target: number
  until: number
}

/** 松手时按指针实际落点计算，不能依赖受控 range 最后一次渲染的 value。 */
export function islandSeekTime(x: number, rect: Pick<DOMRect, 'left' | 'width'>, duration: number) {
  const ratio = Math.max(0, Math.min(1, (x - rect.left) / Math.max(1, rect.width)))
  return Math.min(duration, Math.round(ratio * duration * 10) / 10)
}

/** 命令往返期间仍有旧快照在路上。只接受目标附近的新帧，超时则恢复播放器真值。 */
export function waitingForIslandSeek(
  seek: IslandSeek, state: { position: number; playing: boolean; seeking?: boolean }, now: number,
) {
  const delta = state.position - seek.target
  return now < seek.until && (!!state.seeking || delta < -0.05 || delta > (state.playing ? 0.65 : 0.05))
}

/** 放大前先腾出窗口空间，缩小时等胶囊动画完成。中途悬停会撤销旧的缩窗请求。 */
export function watchIslandBounds(
  mode: IslandMode, surface: HTMLElement, resize: (mode: IslandMode, dpr: number) => void,
) {
  let disposed = false
  let density: MediaQueryList | undefined
  const apply = () => {
    if (disposed) return
    const dpr = window.devicePixelRatio || 1
    resize(mode, dpr)
    density = matchMedia('(resolution: ' + dpr + 'dppx)')
    density.addEventListener('change', apply, { once: true })
  }
  const shrinking = mode === 'peek' || (mode === 'pinned' && window.innerHeight > 44)
  const transitions = shrinking ? surface.getAnimations() : []
  if (transitions.length) void Promise.allSettled(transitions.map(t => t.finished)).then(apply)
  else apply()
  return () => {
    disposed = true
    density?.removeEventListener('change', apply)
  }
}
