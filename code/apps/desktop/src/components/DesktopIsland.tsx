import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { fmtTime } from '@shuyin/core'
import { bridge } from '../lib/bridge'
import { islandSeekTime, waitingForIslandSeek, watchIslandBounds, type IslandMode, type IslandSeek } from '../lib/islandWindow'
import { musicDesk, type DeskData, type DeskState } from '../lib/musicDesk'
import { indexAt, lineSpan, useLyricClock, useLyricFrames, useLyricPaint } from '../lib/smoothClock'
import { IconClose, IconHeart, IconHeartFilled, IconMusicNote, IconNext, IconPause, IconPin, IconPlay, IconPrev } from './icons'
import '../styles/island.css'

export function DesktopIslandWindow() {
  const [data, setData] = useState<DeskData | null>(null)
  const [live, setLive] = useState<DeskState | null>(null)
  const [hovered, setHovered] = useState(false)
  const [keyboard, setKeyboard] = useState(false)
  const [badCover, setBadCover] = useState('')
  const [scrub, setScrub] = useState<number | null>(null)
  const pointer = useRef<number | null>(null)
  const [pending, setPending] = useState<IslandSeek | null>(null)
  const collapse = useRef(0)
  const surface = useRef<HTMLDivElement>(null)
  const text = useRef<HTMLSpanElement>(null)
  const fill = useRef<HTMLSpanElement>(null)
  const [overflow, setOverflow] = useState(0)
  const pinned = !!data?.pinned
  const favorite = !!data?.favorite
  const expanded = hovered || keyboard || scrub !== null
  const mode: IslandMode = expanded ? 'expanded' : pinned ? 'pinned' : 'peek'

  useEffect(() => {
    const offData = musicDesk.onData(setData, () => void musicDesk.action('ready'))
    const offState = musicDesk.onState(state => {
      const now = performance.now()
      setPending(seek => seek && waitingForIslandSeek(seek, state, now) ? seek : null)
      setLive(state)
    })
    return () => { offData(); offState(); clearTimeout(collapse.current) }
  }, [])

  useLayoutEffect(() => {
    if (!bridge.isDesktop || !surface.current) return
    return watchIslandBounds(mode, surface.current, (mode, dpr) => {
      void bridge.invoke('desktop_island_resize', { mode, dpr }).catch(() => setHovered(false))
    })
  }, [mode])

  const current = live && live.index === data?.index ? live : null
  const playing = current?.playing ?? !!data?.playing
  const duration = current?.duration || data?.duration || 0
  const canSeek = !!data?.key && duration > 0 && (!live?.duration || !!current)
  const position = pending?.target ?? current?.position ?? 0
  const shown = Math.min(scrub ?? position, duration)
  const { clock, time } = useLyricClock(position, playing)
  const lines = data?.lines ?? []
  const index = indexAt(lines, time, 0)
  const cur = index >= 0 && lines[index].time >= 0 ? lines[index] : undefined
  const span = cur ? lineSpan(Array.from(cur.text).length, cur.time, lines[index + 1]?.time ?? 0, 0) : 0
  const title = data?.title || '疏音'
  const label = cur?.text || title
  const meta = [cur ? title : '', data?.artist].filter(Boolean).join(' · ')

  useLayoutEffect(() => {
    const el = text.current
    const clip = el?.parentElement
    if (!el || !clip) return
    const measure = () => setOverflow(Math.max(0, el.offsetWidth - clip.clientWidth))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    observer.observe(clip)
    return () => observer.disconnect()
  }, [label, cur])
  const paint = useLyricPaint(fill, cur, span)
  useLyricFrames(clock, mode !== 'peek' && !!lines.length, t => {
    if (indexAt(lines, t, 0) !== index) return true
    paint(t, text.current, overflow)
  })

  const enter = () => { clearTimeout(collapse.current); setHovered(true) }
  const leave = () => {
    clearTimeout(collapse.current)
    collapse.current = window.setTimeout(() => setHovered(false), 180)
  }
  const cancelDrag = () => {
    pointer.current = null
    setScrub(null)
  }
  useLayoutEffect(() => {
    cancelDrag()
    setPending(null)
  }, [data?.key, data?.index, live?.index])
  const atPointer = (e: PointerEvent<HTMLInputElement>) =>
    islandSeekTime(e.clientX, e.currentTarget.getBoundingClientRect(), duration)
  const seekTo = (sec: number) => {
    if (!data || !canSeek || !Number.isFinite(sec)) return
    const seek = { target: sec, until: performance.now() + 4000 }
    setPending(seek)
    // 主窗最小化也直接交给播放器。尚未装载的恢复曲目仍由主窗记下起播位置。
    if (current?.duration) {
      void bridge.invoke('seek', { positionSecs: sec, expectedIndex: data.index }).catch(() => {
        setPending(last => last === seek ? null : last)
      })
    } else {
      void musicDesk.action('seek', { key: data.key, sec })
    }
  }
  const pinLabel = pinned ? '取消置顶，自动隐藏' : '置顶，常驻单行歌词'
  const favLabel = favorite ? '取消收藏' : '收藏'
  return (
    <section className="desktop-island" data-mode={mode} data-playing={playing}
      data-reduced-motion={!!data?.reducedMotion} tabIndex={mode === 'peek' ? 0 : -1}
      aria-label="疏音桌面灵动岛" onPointerEnter={enter} onPointerLeave={leave}
      onPointerDownCapture={() => setKeyboard(false)}
      onFocus={e => { if (e.target.matches(':focus-visible')) setKeyboard(true) }}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setKeyboard(false) }}
      onKeyDown={e => {
        if (e.key !== 'Escape') { setKeyboard(true); return }
        clearTimeout(collapse.current)
        setHovered(false)
        setKeyboard(false)
        cancelDrag()
        if (e.target instanceof HTMLElement) e.target.blur()
      }}>
      <div className="di-surface" ref={surface}>
        <span className="di-handle" aria-hidden="true" />
        <div className="di-body" inert={mode === 'peek'}>
          <div className="di-top">
            <button className="di-track" aria-label={'回到主窗口 · ' + label} title="打开疏音"
              onClick={() => void bridge.invoke('show_main').catch(() => musicDesk.action('open-main'))}>
              <span className="di-cover">
                {data?.cover && data.cover !== badCover
                  ? <img src={data.cover} alt="" draggable={false} onError={() => setBadCover(data.cover)} />
                  : <IconMusicNote width={17} height={17} />}
              </span>
              <span className="di-clip">
                <span className="di-text" key={cur ? 'lyric' : 'title'} ref={text}>
                  {label}
                  {cur && <span className="di-fill" aria-hidden="true" ref={fill}>{label}</span>}
                </span>
              </span>
            </button>
            <div className="di-end">
              <span className="di-levels" aria-hidden="true"><i /><i /><i /><i /><i /></span>
              <button className="di-close" aria-label="关闭灵动岛" title="关闭灵动岛" inert={!expanded}
                onClick={() => void musicDesk.action('close-island')}>
                <IconClose width={13} height={13} />
              </button>
            </div>
          </div>
          <div className="di-detail" inert={!expanded}>
            <div className="di-meta">{meta || (data?.key ? (playing ? '正在播放' : '已暂停') : '等待播放')}</div>
            <input type="range" className="di-progress" aria-label="播放进度" min={0} max={duration || 1}
              step={0.1} value={shown} disabled={!canSeek}
              style={{ ['--progress' as string]: (duration ? shown / duration * 100 : 0) + '%' }}
              onPointerDown={e => {
                if (e.button !== 0 || pointer.current !== null) return
                e.preventDefault()
                e.currentTarget.setPointerCapture(e.pointerId)
                pointer.current = e.pointerId
                setScrub(atPointer(e))
              }}
              onPointerMove={e => {
                if (pointer.current === e.pointerId) setScrub(atPointer(e))
              }}
              onChange={e => {
                // 键盘和辅助设备仍使用原生 range。
                if (pointer.current === null) seekTo(e.currentTarget.valueAsNumber)
              }}
              onPointerCancel={e => { if (pointer.current === e.pointerId) cancelDrag() }}
              onLostPointerCapture={e => { if (pointer.current === e.pointerId) cancelDrag() }}
              onPointerUp={e => {
                if (pointer.current !== e.pointerId) return
                seekTo(atPointer(e))
                cancelDrag()
              }} />
            <div className="di-controls">
              <span>{fmtTime(shown)}</span>
              <button className="di-fav" aria-label={favLabel} title={favLabel} aria-pressed={favorite}
                disabled={!data?.key} onClick={() => void musicDesk.action('favorite', { key: data?.key })}>
                {favorite ? <IconHeartFilled /> : <IconHeart />}
              </button>
              <button aria-label="上一首" onClick={() => void musicDesk.action('prev')}><IconPrev width={16} height={16} /></button>
              <button className="di-play" aria-label={playing ? '暂停' : '播放'} onClick={() => void musicDesk.action('playpause')}>
                {playing ? <IconPause width={17} height={17} /> : <IconPlay width={17} height={17} />}
              </button>
              <button aria-label="下一首" onClick={() => void musicDesk.action('next')}><IconNext width={16} height={16} /></button>
              <button className="di-pin" aria-label={pinLabel} title={pinLabel} aria-pressed={pinned}
                onClick={() => void musicDesk.action('pin-island', { pinned: !pinned })}>
                <IconPin />
              </button>
              <span>{fmtTime(duration)}</span>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
