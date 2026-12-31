/**
 * 歌词搜索表单：桌面内联，手机放在歌词渐隐和翻页轨道之外。
 *
 * 为什么不常显：大部分时候歌名、歌手都是对的，空态里常摆两个输入框只会更乱。
 * 只有用户主动点了搜索才让他改——元数据错了是搜不到歌词最常见的原因
 * （标题带着 `(Live)` / `伴奏`、歌手是「未知艺术家」、文件名和 tag 对不上），
 * 给他一个改的地方，比让他反复点重搜有用。
 *
 * 两个框都用当前曲目的信息预填：多数情况只需要改其中一个字。
 */
import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { IconRefresh } from './icons'
import { Modal } from './Modal'

interface Props {
  title: string
  artist: string
  phone?: boolean
  onSubmit(q: { title: string; artist: string }): void
}

export function LyricSearch(props: Props) {
  const [open, setOpen] = useState(false)
  if (!open) return (
    <button type="button" className="ghost-btn" onClick={() => setOpen(true)}>
      <IconRefresh width={13} height={13} /> 在线搜索歌词
    </button>
  )
  return <LyricSearchForm {...props} onClose={() => setOpen(false)} />
}

function LyricSearchForm({ title, artist, phone, onSubmit, onClose }: Props & { onClose(): void }) {
  const [q, setQ] = useState(title)
  const [a, setA] = useState(artist)
  const layer = useRef<HTMLDivElement>(null)
  const first = useRef<HTMLInputElement>(null)

  useLayoutEffect(() => {
    const el = layer.current
    const vv = window.visualViewport
    // iOS 弹键盘时还可能平移可见区域，单看键盘高度会把表单推到屏幕上方。
    const sync = () => {
      if (!el || !vv) return
      el.style.setProperty('--lyr-top', vv.offsetTop + 'px')
      el.style.setProperty('--lyr-height', vv.height + 'px')
    }
    sync()
    if (el) {
      vv?.addEventListener('resize', sync)
      vv?.addEventListener('scroll', sync)
    }
    first.current?.focus({ preventScroll: true })
    return () => {
      vv?.removeEventListener('resize', sync)
      vv?.removeEventListener('scroll', sync)
    }
  }, [])

  const form = (
    <form
      className="lyr-search"
      onSubmit={e => {
        e.preventDefault()
        if (!q.trim()) return
        onClose()
        onSubmit({ title: q.trim(), artist: a.trim() })
      }}
    >
      <input
        ref={first}
        className="text-input"
        value={q}
        onChange={e => setQ(e.target.value)}
        placeholder="歌名"
        aria-label="歌名"
        enterKeyHint="search"
      />
      <input
        className="text-input"
        value={a}
        onChange={e => setA(e.target.value)}
        placeholder="歌手（可留空）"
        aria-label="歌手"
        enterKeyHint="search"
      />
      <span className="lyr-search-act">
        <button type="submit" className={phone ? 'primary-btn' : 'ghost-btn'} disabled={!q.trim()}>
          <IconRefresh width={13} height={13} /> 搜索
        </button>
        <button type="button" className="link-btn" onClick={onClose}>取消</button>
      </span>
    </form>
  )
  if (!phone) return form
  return createPortal(
    <div className="lyr-search-layer" ref={layer}>
      <Modal open title="在线搜索歌词" onClose={onClose}>{form}</Modal>
    </div>,
    document.body,
  )
}
