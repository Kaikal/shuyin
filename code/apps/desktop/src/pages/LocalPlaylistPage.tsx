/**
 * 本地歌单详情：一个歌单里到底有哪些歌。
 *
 * 曲目只存曲库 id，渲染时按顺序查曲库——文件被移走/删掉就自然不显示（并提示缺几首），
 * 不会出现「点了没反应」的幽灵条目。
 *
 * 导入歌单里「曲库里没有」的歌单独列在下方：那些是用户原本想听、
 * 但本地还没有的，留着比直接丢掉有用得多。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { fmtTime, type LocalTrack } from '@shuyin/core'
import { usePlayer } from '../lib/PlayerProvider'
import { usePlaylists, mosaicOf } from '../lib/localPlaylists'
import { Cover } from '../components/Cover'
import { Modal } from '../components/Modal'
import { ContextMenu, type MenuItem } from '../components/ContextMenu'
import { AddToPlaylistDialog } from '../components/AddToPlaylistDialog'
import { toast } from '../lib/toast'
import { queueToast } from '../lib/queueToast'
import { addFavs } from '../lib/favTracks'
import { confirm } from '../lib/confirm'
import { consumeLongPress, longPressProps } from '../lib/longPress'
import { isCoarsePointer } from '../lib/shellMode'
import { resyncScroll } from '../lib/scrollFix'
import { bridge } from '../lib/bridge'
import {
  IconCheck, IconClose, IconFolder, IconLyric, IconMore, IconMusicNote, IconNext, IconPlay, IconPlus,
  IconSearch, IconTrash,
} from '../components/icons'

interface Props {
  id: string
  onBack(): void
  onOpenDetail(t: LocalTrack): void
}

export function LocalPlaylistPage({ id, onBack, onOpenDetail }: Props) {
  const p = usePlayer()
  const pl = usePlaylists()
  const list = pl.lists.find(x => x.id === id)
  const [picking, setPicking] = useState(false)
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [renaming, setRenaming] = useState(false)
  const [draft, setDraft] = useState('')
  /* 列表里的多选：Ctrl 点单选、Shift 点连选，右键出菜单 */
  const [sel, setSel] = useState<Set<string>>(() => new Set())
  const anchor = useRef(-1)
  const [menu, setMenu] = useState<{ x: number; y: number; track: LocalTrack; index: number } | null>(null)
  /*
   * 页头那颗「⋯」（只出现在手机上）：重命名 / 删除收进菜单。
   *
   * 五颗按钮在 390 宽下必然折两行——用户 2026-11-23 的原话是
   * 「标题按钮就占据了大部分，歌曲信息显示的空间太少」。手机只留
   * 「播放全部 + 下一首 + 添加 + ⋯」一行，剩下两颗走这里。
   */
  const [headMenu, setHeadMenu] = useState<{ x: number; y: number } | null>(null)
  const [addTo, setAddTo] = useState<string[] | null>(null)
  /** 加入歌单弹窗的迁移模式：true = 目标收好后把这几首从本歌单移除 */
  const [moveMode, setMoveMode] = useState(false)

  /*
   * iOS 滚动诊断（1.0.1.iosfix1 临时埋点，修好就撤）。
   *
   * 用户反馈：洛雪导入歌单（.plp-list，约 300 行）上「手指往下拉不动（想看
   * 列表前面的歌）、往上推正常、位置不固定；全选后两个方向都滑不动」。
   * 静态排查已清掉 JS 手势层（pageSwipe / edgeBack / longPress 对纵向全部
   * 放行）与布局链（.pl-detail 是 flex 列、.plp-list 是唯一滚动容器）。
   * 剩下两个候选机制，靠这份日志分辨：
   *   · touch frames>0 但 scroll 一条不发 → 手势被 WebKit 判给了别的容器（吞手势）；
   *   · scroll 在发、top 在变 → 滚动本体是好的，是绘制/合成没跟上（滚了没画）。
   * scroll 节流 400ms（一段惯性滚动只落几条），touch 按一次按压汇总一条。
   */
  const listRef = useRef<HTMLDivElement>(null)
  /** 触摸起始时刻：长按补发的 contextmenu 不能当成桌面右键去重置选择 */
  const touchAt = useRef(0)
  useEffect(() => {
    if (!isCoarsePointer) return
    const list = listRef.current
    if (!list) return
    let lastScrollTrace = 0
    const onScroll = () => {
      const now = Date.now()
      if (now - lastScrollTrace < 400) return
      lastScrollTrace = now
      void bridge.trace(`plp scroll top=${Math.round(list.scrollTop)} sh=${list.scrollHeight} ch=${list.clientHeight}`)
    }
    list.addEventListener('scroll', onScroll, { passive: true })
    let sx = 0
    let sy = 0
    let lx = 0
    let ly = 0
    let frames = 0
    let t0 = 0
    let live = false
    const ts = (e: TouchEvent) => {
      const t = e.touches[0]
      if (!t || !(e.target as HTMLElement | null)?.closest?.('.plp-list')) { live = false; return }
      live = true
      sx = lx = t.clientX
      sy = ly = t.clientY
      frames = 0
      t0 = Date.now()
    }
    const tm = (e: TouchEvent) => {
      if (!live) return
      const t = e.touches[0]
      if (!t) return
      frames++
      lx = t.clientX
      ly = t.clientY
    }
    const te = () => {
      if (!live || !frames) return
      live = false
      void bridge.trace(`plp touch ${Date.now() - t0}ms frames=${frames} dx=${Math.round(lx - sx)} dy=${Math.round(ly - sy)} top=${Math.round(list.scrollTop)}`)
    }
    window.addEventListener('touchstart', ts, { capture: true, passive: true })
    window.addEventListener('touchmove', tm, { capture: true, passive: true })
    window.addEventListener('touchend', te, { capture: true, passive: true })
    window.addEventListener('touchcancel', te, { capture: true, passive: true })
    return () => {
      list.removeEventListener('scroll', onScroll)
      window.removeEventListener('touchstart', ts, true)
      window.removeEventListener('touchmove', tm, true)
      window.removeEventListener('touchend', te, true)
      window.removeEventListener('touchcancel', te, true)
    }
  }, [])

  const tracks = useMemo(() => (list ? pl.tracksOf(list, p.library) : []), [list, pl, p.library])
  const total = tracks.reduce((n, t) => n + t.duration, 0)
  const mosaic = useMemo(() => mosaicOf(tracks, 4), [tracks])
  const missing = list?.missing ?? []
  const selTracks = useMemo(() => tracks.filter(t => sel.has(t.id)), [tracks, sel])
  const allSel = tracks.length > 0 && selTracks.length === tracks.length
  const someSel = selTracks.length > 0 && !allSel
  /** 有选中项时列表会隐藏封面列（布局大幅变化），滚动区域要重算一次 */
  const selecting = sel.size > 0

  /*
   * 行数变了 / 进入选中态（封面列整列消失）之后，重同步一次滚动容器的
   * 「可滚动区域」。iOS / macOS 的 WebKit 会缓存这个尺寸，不更新就会出现
   * 「手指往下拉不动、位置不固定、全选后两个方向都滑不动」——用户
   * 2026-11-30 报的就是这个。详见 `lib/scrollFix.ts`。
   */
  useEffect(() => {
    resyncScroll(listRef.current)
  }, [tracks, selecting])

  const clearSel = useCallback(() => { setSel(new Set()); anchor.current = -1 }, [])

  const toggleOne = (id: string, index: number) => {
    setSel(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    anchor.current = index
  }

  const selectRange = (from: number, to: number, additive: boolean) => {
    const [lo, hi] = from <= to ? [from, to] : [to, from]
    const ids = tracks.slice(lo, hi + 1).map(t => t.id)
    setSel(prev => {
      const next = additive ? new Set(prev) : new Set<string>()
      ids.forEach(id => next.add(id))
      return next
    })
    anchor.current = to
  }

  const toggleAll = () => {
    if (allSel) clearSel()
    else { setSel(new Set(tracks.map(t => t.id))); anchor.current = -1 }
  }

  /* Ctrl+A 全选 / Esc 取消（输入框里不抢键） */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName?.toLowerCase()
      if (tag === 'input' || tag === 'textarea') return
      if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A')) {
        e.preventDefault()
        setSel(new Set(tracks.map(t => t.id)))
        anchor.current = -1
        return
      }
      if (e.key === 'Escape' && sel.size) clearSel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [tracks, sel.size, clearSel])

  const onRowClick = (t: LocalTrack, i: number, e: React.MouseEvent) => {
    if (e.shiftKey && anchor.current >= 0) { selectRange(anchor.current, i, e.ctrlKey || e.metaKey); return }
    if (e.ctrlKey || e.metaKey) { toggleOne(t.id, i); return }
    /*
     * 多选态下单击 = 勾选/取消这一首，不是「只留这一首」。
     * 旧写法 setSel(new Set([t.id])) 会把前面勾的全清掉——手机上想选三首，
     * 点第二首第一首就没了，用户看到的就是「每次只能选一条」。
     * 与 PlaylistDetailPage 的同类修复对齐（文件管理器手感）。
     */
    if (sel.size > 0) { toggleOne(t.id, i); return }
    p.playList(tracks, i)
  }

  /*
   * 批量收藏 / 迁移（用户 2026-12-01）：
   *   · 「收藏」= 收进「我喜欢的音乐」——批量多选以前到不了那里（favTracks 不在
   *     `pl.lists` 里，加入歌单弹窗选不到它）；
   *   · 「迁移到歌单」= 目标收好后自动从本歌单移除，整理歌单不再要「加入 + 移除」两步。
   * 复制信息从批量条撤掉（用户原话「批量选的时候复制歌曲信息那个就不要了」），
   * 单曲右键菜单里那份保留。
   */
  const favSel = () => {
    const n = selTracks.length
    if (!n) return
    void addFavs(selTracks).then(k => {
      toast(k ? `已收藏 ${k} 首到「我喜欢的音乐」` : '这些歌都已经收藏过了', { ok: k > 0 })
      if (k) clearSel()
    })
  }

  const removeSel = async () => {
    if (!list || !selTracks.length) return
    const n = selTracks.length
    if (n > 1) {
      const ok = await confirm({
        title: `从歌单移除 ${n} 首？`,
        message: '只从这个歌单里拿掉，歌还在曲库里。',
        confirmText: '移除',
        danger: true,
      })
      if (!ok) return
    }
    selTracks.forEach(t => pl.removeTrack(list.id, t.id))
    clearSel()
    toast(`已从歌单移除 ${n} 首`)
  }

  /* 删除歌单：页头按钮和手机「⋯」菜单共用一份（确认文案只该有一处） */
  const askDelete = () => {
    if (!list) return
    void confirm({
      title: `删除歌单「${list.name}」？`,
      message: '只删这个歌单，歌还在曲库里。',
      confirmText: '删除',
      danger: true,
    }).then(ok => {
      if (!ok) return
      pl.remove(list.id)
      onBack()
    })
  }

  const headMenuItems = (): MenuItem[] => [
    {
      id: 'rename', label: '重命名歌单',
      icon: <IconMusicNote width={14} height={14} />,
      onSelect: () => { setDraft(list?.name ?? ''); setRenaming(true) },
    },
    {
      id: 'add', label: '添加歌曲',
      icon: <IconPlus width={14} height={14} />,
      onSelect: () => { setPicked(new Set()); setQuery(''); setPicking(true) },
    },
    { id: 'd1', label: '', divider: true, onSelect: () => {} },
    { id: 'del', label: '删除歌单', danger: true, icon: <IconTrash width={14} height={14} />, onSelect: askDelete },
  ]

  const rowMenu = (t: LocalTrack, i: number): MenuItem[] => [
    { id: 'play', label: '播放', icon: <IconPlay width={14} height={14} />, onSelect: () => p.playList(tracks, i) },
    { id: 'next', label: '下一首播放', icon: <IconNext width={14} height={14} />, onSelect: () => { queueToast([t], p.queueState.queue, 'next'); p.addToQueue(t, 'next') } },
    { id: 'queue', label: '加入播放列表', icon: <IconPlus width={14} height={14} />, onSelect: () => { queueToast([t], p.queueState.queue, 'end'); p.addToQueue(t, 'end') } },
    { id: 'addpl', label: '加入其它歌单…', icon: <IconMusicNote width={14} height={14} />, onSelect: () => setAddTo([t.id]) },
    { id: 'd1', label: '', divider: true, onSelect: () => {} },
    { id: 'detail', label: '歌曲详情', icon: <IconLyric width={14} height={14} />, onSelect: () => onOpenDetail(t) },
    { id: 'reveal', label: bridge.isAndroid ? '复制路径' : '在文件夹中显示', icon: <IconFolder width={14} height={14} />, onSelect: () => void bridge.revealInFolder(t.path) },
    {
      id: 'copy', label: '复制歌曲信息', icon: <IconLyric width={14} height={14} />,
      onSelect: () => { void navigator.clipboard?.writeText(`${t.title} - ${t.artist}`) },
    },
    { id: 'd2', label: '', divider: true, onSelect: () => {} },
    { id: 'rm', label: '从歌单移除', danger: true, icon: <IconTrash width={14} height={14} />, onSelect: () => { if (list) pl.removeTrack(list.id, t.id) } },
  ]

  /** 添加歌曲的候选：曲库去掉已在歌单里的 */
  const candidates = useMemo(() => {
    const have = new Set(list?.trackIds ?? [])
    const q = query.trim().toLowerCase()
    return p.library
      .filter(t => !have.has(t.id))
      .filter(t => !q || t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q))
      .slice(0, 200)
  }, [p.library, list, query])

  const addPicked = useCallback(() => {
    if (!list || !picked.size) return
    pl.addTracks(list.id, [...picked])
    setPicked(new Set())
    setPicking(false)
  }, [list, picked, pl])

  if (!list) {
    return (
      <div className="page home-page">
        <header className="lib-head">
          <div className="lib-head-left">
            <h1>歌单不存在</h1>
            <p className="lib-status">它可能已经被删掉了</p>
          </div>
          <button className="ghost-btn" onClick={onBack}>← 返回我的</button>
        </header>
      </div>
    )
  }

  return (
    <div className="page home-page pl-detail">
      <header className="plp-head">
        <button className="ghost-btn plp-back" onClick={onBack}>← 我的</button>
        <div className="plp-hero">
          <div className="plp-cover">
            {mosaic.length ? (
              <div className={'home-mosaic n' + mosaic.length}>
                {mosaic.map((src, i) => <img key={i} src={src} alt="" decoding="async" />)}
              </div>
            ) : <span className="home-cover-blank"><IconMusicNote width={26} height={26} /></span>}
          </div>
          <div className="plp-info">
            <div className="plp-kind">{list.origin === 'import' ? `导入自 ${list.originName ?? '歌单文件'}` : '自建歌单'}</div>
            <h1 className="plp-name">{list.name}</h1>
            {list.note && <div className="plp-note">{list.note}</div>}
            <div className="plp-meta">
              <span className="num">{tracks.length} 首</span>
              {total > 0 && <span className="num"> · {fmtTime(total)}</span>}
              {missing.length > 0 && <span className="home-miss"> · 缺 {missing.length} 首</span>}
            </div>
            <div className="plp-acts">
              <button className="primary-btn" disabled={!tracks.length} onClick={() => p.playList(tracks, 0)}>
                <IconPlay width={13} height={13} /> <span className="plp-act-lb">播放全部</span>
              </button>
              {/*
                手机上这三颗只留图标（文字在 390 宽下会把一行撑成两行，
                用户原话「标题按钮就占据了大部分，歌曲信息显示的空间太少」）。
                标签包在 span 里，桌面照旧显示文字，手机 CSS 把 span 收掉、
                按钮压成 36×36 的方形热区；title / aria-label 兜住可读性。
              */}
              <button
                className="ghost-btn plp-ic" disabled={!tracks.length}
                title="下一首播放" aria-label="下一首播放"
                onClick={() => { queueToast(tracks, p.queueState.queue, 'next'); p.addManyToQueue(tracks, 'next') }}
              >
                <IconNext width={13} height={13} /><span className="plp-act-lb">下一首播放</span>
              </button>
              <button
                className="ghost-btn plp-ic"
                title="添加歌曲" aria-label="添加歌曲"
                onClick={() => { setPicked(new Set()); setQuery(''); setPicking(true) }}
              >
                <IconPlus width={13} height={13} /><span className="plp-act-lb">添加歌曲</span>
              </button>
              <button className="ghost-btn plp-sec" onClick={() => { setDraft(list.name); setRenaming(true) }}>重命名</button>
              <button
                className="ghost-btn danger plp-sec"
                onClick={askDelete}
              >
                <IconTrash width={13} height={13} /> 删除
              </button>
              {/* 手机：重命名 / 删除收进这里（撑不下，也不该和「播放全部」抢注意力） */}
              <button
                className="ghost-btn plp-ic plp-more" aria-label="更多歌单操作" title="更多"
                onClick={e => {
                  const r = e.currentTarget.getBoundingClientRect()
                  setHeadMenu({ x: r.left, y: r.bottom })
                }}
              >
                <IconMore width={15} height={15} />
              </button>
            </div>
          </div>
        </div>
      </header>

      {selTracks.length > 0 && (
        <div className="lib-batchbar" role="toolbar" aria-label="批量操作">
          <span className="bb-count">已选 <b className="num">{selTracks.length}</b> 首</span>
          <span className="bb-sep" aria-hidden="true" />
          <div className="bb-actions">
            <button className="bb-btn primary" onClick={() => p.playList(selTracks, 0)}>
              <IconPlay width={12} height={12} /> 播放
            </button>
            <button className="bb-btn" onClick={() => { queueToast(selTracks, p.queueState.queue, 'next'); p.addManyToQueue(selTracks, 'next') }}>
              <IconNext width={12} height={12} /> 下一首播放
            </button>
            <button className="bb-btn" onClick={() => { queueToast(selTracks, p.queueState.queue, 'end'); p.addManyToQueue(selTracks, 'end') }}>
              <IconPlus width={12} height={12} /> 加入播放列表
            </button>
            <button className="bb-btn" onClick={() => { setMoveMode(false); setAddTo(selTracks.map(t => t.id)) }}>
              <IconMusicNote width={12} height={12} /> 加入其它歌单
            </button>
            <button className="bb-btn" onClick={() => { setMoveMode(true); setAddTo(selTracks.map(t => t.id)) }}>
              <IconMusicNote width={12} height={12} /> 迁移到歌单
            </button>
            <button className="bb-btn" onClick={favSel}>
              <IconPlus width={12} height={12} /> 收藏
            </button>
            <button className="bb-btn danger" onClick={removeSel}>
              <IconTrash width={12} height={12} /> 从歌单移除
            </button>
          </div>
          <button className="icon-btn bb-clear" onClick={clearSel} aria-label="取消选择" title="取消选择 (Esc)">
            <IconClose width={13} height={13} />
          </button>
        </div>
      )}

      {tracks.length === 0 ? (
        <div className="empty-state">
          <div className="title">这个歌单还是空的</div>
          <div className="sub">点「添加歌曲」从本地曲库里挑；也可以等导入的歌单匹配上</div>
          <div className="empty-actions">
            <button className="primary-btn" onClick={() => { setPicked(new Set()); setQuery(''); setPicking(true) }}>
              <IconPlus width={13} height={13} /> 添加歌曲
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="plp-listhead">
            <button
              className={'cbx' + (allSel ? ' on' : '') + (someSel ? ' half' : '')}
              role="checkbox" aria-checked={allSel ? true : someSel ? 'mixed' : false}
              aria-label={allSel ? '取消全选' : '全选'}
              title={allSel ? '取消全选' : '全选（Ctrl+A）'}
              onClick={toggleAll}
            >
              {allSel ? <IconCheck width={10} height={10} /> : someSel ? <i className="cbx-dash" /> : null}
            </button>
            <span className="plp-idx num">#</span>
            <span className="plp-covercol" />
            <span className="plp-titlecol">标题</span>
            <span className="plp-dur">时长</span>
            <span className="plp-rmcol" />
          </div>
          <div className="plp-list" ref={listRef} data-selecting={sel.size > 0 ? 'true' : undefined}>
            {tracks.map((t, i) => {
              const live = p.current?.id === t.id
              const on = sel.has(t.id)
              return (
                <div
                  key={t.id}
                  className={'plp-row' + (live ? ' live' : '') + (on ? ' selected' : '')}
                  {...longPressProps(at => {
                    /* 已经选中的行再长按 = 对这一首的菜单（多选态里也能单点操作） */
                    if (on) { setMenu({ x: at.x, y: at.y, track: t, index: i }); return }
                    toggleOne(t.id, i)
                  })}
                  onClick={e => { if (consumeLongPress()) return; onRowClick(t, i, e) }}
                  onTouchStart={() => { touchAt.current = Date.now() }}
                  onDoubleClick={isCoarsePointer ? undefined : () => onOpenDetail(t)}
                  onContextMenu={e => {
                    e.preventDefault()
                    /* 触摸长按补发的 contextmenu：长按那一下已经勾上了，别再重置/弹菜单 */
                    if (Date.now() - touchAt.current < 1000) return
                    // 右键一行要是没在多选里，先把选择切成这一行——跟资源管理器一致
                    if (!on) { setSel(new Set([t.id])); anchor.current = i }
                    setMenu({ x: e.clientX, y: e.clientY, track: t, index: i })
                  }}
                  title="单击播放 · 长按多选"
                >
                  <button
                    className={'cbx plp-cbx' + (on ? ' on' : '')}
                    role="checkbox" aria-checked={on} aria-label={'选中 ' + t.title}
                    onClick={e => { e.stopPropagation(); toggleOne(t.id, i) }}
                  >
                    {on && <IconCheck width={10} height={10} />}
                  </button>
                  <span className="plp-idx num">{live ? <span className="eq-mini"><i /><i /><i /></span> : String(i + 1).padStart(2, '0')}</span>
                  <Cover track={t} size={38} radius={8} />
                  <span className="plp-main">
                    <span className="plp-title">{t.title}</span>
                    <span className="plp-sub">{t.artist} · {t.album}</span>
                  </span>
                  <span className="pill">{t.format}</span>
                  <span className="plp-dur num">{fmtTime(t.duration)}</span>
                  <button
                    className="icon-btn plp-more" aria-label={'更多操作：' + t.title}
                    onClick={e => {
                      e.stopPropagation()
                      const r = e.currentTarget.getBoundingClientRect()
                      // 贴在按钮左下角展开，ContextMenu 自己会收敛进屏幕
                      setMenu({ x: r.left, y: r.bottom, track: t, index: i })
                    }}
                  >
                    <IconMore width={15} height={15} />
                  </button>
                  <button
                    className="icon-btn plp-rm" aria-label={'从歌单移除 ' + t.title}
                    title="从歌单移除（不会删文件）"
                    onClick={e => { e.stopPropagation(); pl.removeTrack(list.id, t.id) }}
                  >
                    <IconClose width={13} height={13} />
                  </button>
                </div>
              )
            })}
          </div>
        </>
      )}

      {missing.length > 0 && (
        <section className="plp-missing">
          <div className="plp-missing-head">
            曲库里还没有的 <b className="num">{missing.length}</b> 首
          </div>
          <div className="plp-missing-list">
            {missing.map((m, i) => (
              <div className="plp-miss-row" key={m.title + m.artist + i}>
                <span className="plp-miss-idx num">{String(i + 1).padStart(2, '0')}</span>
                <span className="plp-miss-name">{m.title}</span>
                <span className="plp-miss-artist">{m.artist || '未知歌手'}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      <Modal
        open={picking}
        title="添加到歌单"
        hint={`已选 ${picked.size} 首`}
        onClose={() => setPicking(false)}
        width={560}
        footer={
          <>
            <span className="modal-note">{candidates.length} 首可选</span>
            <button className="ghost-btn" onClick={() => setPicking(false)}>取消</button>
            <button className="primary-btn" disabled={!picked.size} onClick={addPicked}>
              加入 {picked.size || ''} 首
            </button>
          </>
        }
      >
        <div className="search-box atp-search">
          <IconSearch width={14} height={14} />
          <input
            className="text-input" placeholder="搜索本地曲库" autoFocus
            value={query} onChange={e => setQuery(e.target.value)}
          />
        </div>
        <div className="atp-picklist">
          {candidates.length === 0 && <div className="atp-empty">曲库里没有可加的歌了</div>}
          {candidates.map(t => {
            const on = picked.has(t.id)
            return (
              <button
                key={t.id}
                className={'atp-pickrow' + (on ? ' on' : '')}
                onClick={() => setPicked(prev => {
                  const n = new Set(prev)
                  if (n.has(t.id)) n.delete(t.id)
                  else n.add(t.id)
                  return n
                })}
              >
                <span className={'cbx' + (on ? ' on' : '')} aria-hidden="true" />
                <Cover track={t} size={32} radius={7} />
                <span className="atp-pickmain">
                  <span className="atp-pickname">{t.title}</span>
                  <span className="atp-picksub">{t.artist}</span>
                </span>
                <span className="num atp-pickdur">{fmtTime(t.duration)}</span>
              </button>
            )
          })}
        </div>
      </Modal>

      <Modal
        open={renaming}
        title="重命名歌单"
        onClose={() => setRenaming(false)}
        width={380}
        footer={
          <>
            <button className="ghost-btn" onClick={() => setRenaming(false)}>取消</button>
            <button
              className="primary-btn" disabled={!draft.trim()}
              onClick={() => { pl.rename(list.id, draft); setRenaming(false) }}
            >
              保存
            </button>
          </>
        }
      >
        <input
          className="text-input" autoFocus maxLength={60} value={draft}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && draft.trim()) { pl.rename(list.id, draft); setRenaming(false) } }}
        />
      </Modal>

      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={rowMenu(menu.track, menu.index)} onClose={() => setMenu(null)} />
      )}

      {headMenu && (
        <ContextMenu x={headMenu.x} y={headMenu.y} items={headMenuItems()} onClose={() => setHeadMenu(null)} />
      )}

      <AddToPlaylistDialog
        open={!!addTo}
        trackIds={addTo ?? []}
        /* 迁移模式把整批曲目带上：弹窗里「收藏到我喜欢」要拿元数据建记录 */
        tracks={addTo ? tracks.filter(t => addTo.includes(t.id)) : undefined}
        moveFrom={moveMode && list ? { id: list.id, name: list.name } : undefined}
        onClose={() => { setAddTo(null); setMoveMode(false) }}
        onDone={text => toast(text, { ok: true })}
      />
    </div>
  )
}
