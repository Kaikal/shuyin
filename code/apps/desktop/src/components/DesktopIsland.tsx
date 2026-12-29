import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { fmtTime } from '@shuyin/core'
import { bridge } from '../lib/bridge'
import { musicDesk, type DeskData } from '../lib/musicDesk'
import { indexAt, lineSpan, useLyricClock, useLyricFrames, useLyricPaint } from '../lib/smoothClock'
import { IconClose, IconMusicNote, IconNext, IconPause, IconPlay, IconPrev } from './icons'
import '../styles/island.css'

export function DesktopIslandWindow() {
  const [data, setData] = useState<DeskData | null>(null)
  const [live, setLive] = useState<{ position: number; duration: number; playing: boolean } | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [badCover, setBadCover] = useState('')
  const [scrub, setScrub] = useState<number | null>(null)
  const collapse = useRef(0)
  const text = useRef<HTMLSpanElement>(null)
  const fill = useRef<HTMLSpanElement>(null)
  const [overflow, setOverflow] = useState(0)

  useEffect(() => {
    const offData = musicDesk.onData(setData, () => void musicDesk.action('ready'))
    const offState = musicDesk.onState(setLive)
    return () => { offData(); offState(); clearTimeout(collapse.current) }
  }, [])

  useLayoutEffect(() => {
    if (!bridge.isDesktop) return
    const resize = () => void bridge.invoke('desktop_island_resize', {
      expanded, dpr: window.devicePixelRatio || 1,
    }).catch(() => setExpanded(false))
    resize()
    const density = matchMedia('(resolution: ' + window.devicePixelRatio + 'dppx)')
    density.addEventListener('change', resize)
    return () => density.removeEventListener('change', resize)
  }, [expanded])

  const playing = live?.playing ?? !!data?.playing
  const duration = live?.duration || data?.duration || 0
  const position = live?.position ?? 0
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
  useLyricFrames(clock, !!lines.length, t => {
    if (indexAt(lines, t, 0) !== index) return true
    paint(t, text.current, overflow)
  })

  const enter = () => { clearTimeout(collapse.current); setExpanded(true) }
  const leave = () => {
    clearTimeout(collapse.current)
    collapse.current = window.setTimeout(() => setExpanded(false), 220)
  }
  useEffect(() => setScrub(null), [data?.key, expanded])
  return (
    <section className="desktop-island" data-expanded={expanded} data-playing={playing}
      aria-label="疏音桌面灵动岛" onPointerEnter={enter} onPointerLeave={leave}
      onFocus={enter} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) leave() }}
      onKeyDown={e => { if (e.key === 'Escape') setExpanded(false) }}>
      <div className="di-top">
        <button className="di-track" aria-label={'回到主窗口 · ' + label} onClick={() => void musicDesk.action('open-main')}>
          <span className="di-cover">
            {data?.cover && data.cover !== badCover
              ? <img src={data.cover} alt="" onError={() => setBadCover(data.cover)} />
              : <IconMusicNote width={17} height={17} />}
          </span>
          <span className="di-clip">
            <span className="di-text" key={cur ? 'lyric' : 'title'} ref={text}>
              {label}
              {cur && <span className="di-fill" aria-hidden="true" ref={fill}>{label}</span>}
            </span>
          </span>
        </button>
        {expanded
          ? <button className="di-close" aria-label="关闭灵动岛" onClick={() => void musicDesk.action('close-island')}>
              <IconClose width={13} height={13} />
            </button>
          : <span className="di-levels" aria-hidden="true"><i /><i /><i /><i /><i /></span>}
      </div>
      {expanded && <div className="di-detail">
        <div className="di-meta">{meta || (data?.key ? (playing ? '正在播放' : '已暂停') : '等待播放')}</div>
        <input type="range" className="di-progress" aria-label="播放进度" min={0} max={duration || 1}
          step={0.1} value={shown} disabled={!duration}
          style={{ ['--progress' as string]: (duration ? shown / duration * 100 : 0) + '%' }}
          onPointerDown={e => {
            e.currentTarget.setPointerCapture(e.pointerId)
            setScrub(shown)
          }}
          onChange={e => {
            const sec = e.currentTarget.valueAsNumber
            if (scrub === null) void musicDesk.action('seek', { sec })
            else setScrub(sec)
          }}
          onPointerCancel={() => setScrub(null)}
          onPointerUp={e => {
            // 拖动过程只预览时间，松手后只发一次跳播，避免重复装载在线音频。
            if (scrub !== null) void musicDesk.action('seek', { sec: e.currentTarget.valueAsNumber })
            setScrub(null)
          }} />
        <div className="di-controls">
          <span>{fmtTime(shown)}</span>
          <button aria-label="上一首" onClick={() => void musicDesk.action('prev')}><IconPrev width={16} height={16} /></button>
          <button className="di-play" aria-label={playing ? '暂停' : '播放'} onClick={() => void musicDesk.action('playpause')}>
            {playing ? <IconPause width={17} height={17} /> : <IconPlay width={17} height={17} />}
          </button>
          <button aria-label="下一首" onClick={() => void musicDesk.action('next')}><IconNext width={16} height={16} /></button>
          <span>{fmtTime(duration)}</span>
        </div>
      </div>}
    </section>
  )
}
