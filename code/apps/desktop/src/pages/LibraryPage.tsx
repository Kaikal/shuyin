/**
 * 本地音乐页：扫描（全部音乐 / 全盘 / 指定文件夹）+ 搜索 + 虚拟滚动列表。
 * 行内 ⋯ 与右键均打开同一套操作菜单；双击行打开歌曲详情。
 *
 * 多选：行首勾选框 / Ctrl(⌘) 点选 / Shift 区间 / 表头全选 / Ctrl+A；
 * 选中后出现批量工具条，可批量播放、加入队列、复制信息、移出曲库。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { fmtTime, type LocalTrack } from '@shuyin/core'
import { usePlayer } from '../lib/PlayerProvider'
import { bridge, type ScanProgressPayload } from '../lib/bridge'
import { KEYS, settings } from '../lib/settings'
import { toast } from '../lib/toast'
import { queueToast } from '../lib/queueToast'
import { addFavs } from '../lib/favTracks'
import { consumeLongPress, longPressProps } from '../lib/longPress'
import { isCoarsePointer, useShell } from '../lib/shellMode'
import { confirm } from '../lib/confirm'
import { Cover } from '../components/Cover'
import { VList } from '../components/VList'
import { ContextMenu, type MenuItem } from '../components/ContextMenu'
import { ActionSheet } from '../components/ActionSheet'
import { useFavs, favRecOf } from '../lib/favTracks'
import { AddToPlaylistDialog } from '../components/AddToPlaylistDialog'
import {
  IconCheck, IconClose, IconFolder, IconHeart, IconHeartFilled, IconLyric, IconMusicNote, IconNext, IconPlay, IconPlus,
  IconRefresh, IconSearch, IconTrash,
} from '../components/icons'

interface Props {
  onOpenDetail(track: LocalTrack): void
  /** 嵌在「我的」页面里时不再画自己的大标题，交给外层 */
  embedded?: boolean
  /** 外层滚动容器：给了就让列表跟着页面滚（不再自己套一层滚动条） */
  scrollParent?: React.RefObject<HTMLElement | null>
  /** 作为「我的」的子页打开时，左上角给一个返回 */
  onBack?: () => void
  backLabel?: string
  /** 进来时停在哪一类：从「我喜欢的音乐」点进来直接是收藏 */
  initialChip?: 'all' | 'fav'
}

export function LibraryPage({
  onOpenDetail, embedded = false, scrollParent, onBack, backLabel = '返回我的',
  initialChip = 'all',
}: Props) {
  const p = usePlayer()
  const shell = useShell()
  /** 车机（设计稿 11）：标题写「媒体库」，页头收干净 */
  const car = shell === 'car'
  const [query, setQuery] = useState('')
  const [menu, setMenu] = useState<{ x: number; y: number; track: LocalTrack } | null>(null)
  /** 触屏长按弹出的底部面板（设计稿 06） */
  const [sheet, setSheet] = useState<LocalTrack | null>(null)
  const favs = useFavs()
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  /** 「加入歌单」弹窗要处理的曲目 id（单首或批量） */
  const [addTo, setAddTo] = useState<string[] | null>(null)
  /** Shift 区间选择的锚点（filtered 里的下标） */
  const anchorRef = useRef(-1)
  /** 用户是否已经动过搜索框：动过就别被存档回填覆盖 */
  const queryTouched = useRef(false)
  const searchRef = useRef<HTMLInputElement>(null)
  const clearSearch = () => {
    queryTouched.current = true
    setQuery('')
    searchRef.current?.focus()
  }
  const cur = p.current

  const progress: ScanProgressPayload | null = p.scanProgress

  /* 分类：设计稿 11 的 chip 行。手机/车机才显示（桌面靠表头排序与搜索）。 */
  const [chip, setChip] = useState<'all' | 'fav'>(initialChip)
  const filtered = useMemo(() => {
    const base = chip === 'fav' ? p.library.filter(t => favs.ids.has(t.id)) : p.library
    const q = query.trim().toLowerCase()
    if (!q) return base
    return base.filter(t =>
      t.title.toLowerCase().includes(q) ||
      t.artist.toLowerCase().includes(q) ||
      t.album.toLowerCase().includes(q))
  }, [p.library, query, chip, favs.ids])

  const selectedTracks = useMemo(
    () => filtered.filter(t => selected.has(t.id)),
    [filtered, selected],
  )
  const allChecked = filtered.length > 0 && selectedTracks.length === filtered.length
  const someChecked = selectedTracks.length > 0 && !allChecked

  const fullLabel = bridge.isMac ? '扫描所有已选目录' : '全盘扫描'
  const fastLabel = bridge.isMac ? '扫描音乐文件夹' : '扫描全部音乐'
  const scopeLabel = p.scanScope === 'full' ? fullLabel : p.scanScope === 'custom' ? '指定文件夹' : '音乐文件夹'

  const statusText = p.scanning
    ? (progress
        ? (progress.parsed > 0
            ? `正在解析元数据 ${progress.parsed} / ${progress.found}`
            : progress.currentDir || '正在查找音频文件…')
        : '正在扫描…')
    : p.library.length
      ? [
        query.trim() || chip === 'fav' ? `匹配 ${filtered.length} / ${p.library.length} 首` : `共 ${p.library.length} 首`,
          scopeLabel,
          p.lastSkipped > 0 ? `已过滤 ${p.lastSkipped} 个无效文件` : '',
          p.lastTruncated ? '扫描达上限已停止' : '',
          p.lastScanAt ? '上次扫描 ' + relTime(p.lastScanAt) : '',
        ].filter(Boolean).join(' · ')
      : '还没有扫描过本地音乐'

  /* 搜索词：跟上次一样，回来接着看 */
  useEffect(() => {
    void settings.get<string>(KEYS.uiQuery).then(v => {
      if (!queryTouched.current && typeof v === 'string') setQuery(v)
    })
  }, [])
  useEffect(() => {
    if (!queryTouched.current) return
    if (!query) { void settings.set(KEYS.uiQuery, ''); return }
    const id = window.setTimeout(() => void settings.set(KEYS.uiQuery, query), 400)
    return () => window.clearTimeout(id)
  }, [query])

  /* 筛选后只保留可见的勾选，避免批量操作栏消失后点击歌曲仍在勾选。 */
  useEffect(() => {
    anchorRef.current = -1
    setSelected(prev => {
      if (!prev.size) return prev
      const alive = new Set(filtered.map(t => t.id))
      const next = new Set([...prev].filter(id => alive.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [filtered])

  /* ---------- 多选 ---------- */

  const clearSel = useCallback(() => {
    setSelected(new Set())
    anchorRef.current = -1
  }, [])

  const toggleOne = (id: string, index: number) => {
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    anchorRef.current = index
  }

  const selectRange = (from: number, to: number, additive: boolean) => {
    const [lo, hi] = from <= to ? [from, to] : [to, from]
    const ids = filtered.slice(lo, hi + 1).map(t => t.id)
    setSelected(prev => {
      const next = additive ? new Set(prev) : new Set<string>()
      ids.forEach(id => next.add(id))
      return next
    })
    anchorRef.current = to
  }

  const toggleAll = () => {
    if (allChecked) clearSel()
    else {
      setSelected(new Set(filtered.map(t => t.id)))
      anchorRef.current = -1
    }
  }

  /* Ctrl+A 全选 / Esc 取消（输入框内不抢键） */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || document.querySelector('.modal-scrim:not([data-closing])')) return
      if (searchRef.current?.closest('.page-slot:not([data-active])')) return
      const tag = (e.target as HTMLElement)?.tagName?.toLowerCase()
      if (tag === 'input' || tag === 'textarea') return
      if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A')) {
        e.preventDefault()
        setSelected(new Set(filtered.map(t => t.id)))
        anchorRef.current = -1
        return
      }
      if (e.key === 'Escape' && selected.size) clearSel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [filtered, selected.size, clearSel])

  const onRowClick = (t: LocalTrack, i: number, e: React.MouseEvent) => {
    if (e.shiftKey && anchorRef.current >= 0) {
      selectRange(anchorRef.current, i, e.ctrlKey || e.metaKey)
      return
    }
    if (e.ctrlKey || e.metaKey || selected.size > 0) {
      toggleOne(t.id, i)
      return
    }
    p.playList(filtered, i)
  }

  /* ---------- 批量操作 ---------- */

  /* 批量收藏（用户 2026-12-01）：多选的歌一键收进「我喜欢的音乐」。
   * 收藏列表不在 `pl.lists` 里，以前批量条根本给不出这个落点。
   * 「复制信息」从批量条撤掉了（用户原话「批量选的时候复制歌曲信息那个就不要了」），
   * 单曲右键/长按菜单里那份保留。 */
  const favSelected = () => {
    const n = selectedTracks.length
    if (!n) return
    void addFavs(selectedTracks).then(k => {
      toast(k ? `已收藏 ${k} 首到「我喜欢的音乐」` : '这些歌都已经收藏过了', { ok: k > 0 })
      if (k) clearSel()
    })
  }

  const removeSelected = async () => {
    const n = selectedTracks.length
    if (!n) return
    if (n > 1) {
      const ok = await confirm({
        title: `从曲库移除 ${n} 首歌曲？`,
        message: '只会移出曲库，不会删除磁盘上的文件。',
        confirmText: '移除',
        danger: true,
      })
      if (!ok) return
    }
    await p.removeTracks(selectedTracks.map(t => t.id))
    clearSel()
  }

  const addFolder = async () => {
    const dir = await bridge.pickMusicFolder()
    if (!dir) return
    const saved = (await settings.get<string[]>(KEYS.scanDirs)) ?? []
    const dirs = Array.from(new Set([...saved, dir]))
    await p.scan('custom', dirs)
  }

  const buildMenu = useCallback((track: LocalTrack, index: number): MenuItem[] => {
    /*
     * 「在文件夹中显示」在安卓上没有等价能力，`bridge.revealInFolder` 会退化成
     * 「把路径写进剪贴板」。以前手机菜单干脆不出现这一项，结果用户到处找不到
     * 「这首歌在哪」——现在照常显示，文案跟着平台说清楚是「复制路径」。
     */
    const reveal: MenuItem = {
      id: 'reveal',
      label: bridge.isAndroid ? '复制路径' : '在文件夹中显示',
      icon: <IconFolder width={14} height={14} />,
      onSelect: () => void bridge.revealInFolder(track.path),
    }
    return [
      { id: 'play', label: '播放', icon: <IconPlay width={14} height={14} />, onSelect: () => p.playList(filtered, index) },
      { id: 'next', label: '下一首播放', icon: <IconNext width={14} height={14} />, onSelect: () => { queueToast([track], p.queueState.queue, 'next'); p.addToQueue(track, 'next') } },
      { id: 'queue', label: '加入播放列表', icon: <IconPlus width={14} height={14} />, onSelect: () => { queueToast([track], p.queueState.queue, 'end'); p.addToQueue(track, 'end') } },
      { id: 'addpl', label: '加入歌单…', icon: <IconMusicNote width={14} height={14} />, onSelect: () => setAddTo([track.id]) },
      { id: 'd1', label: '', divider: true, onSelect: () => {} },
      { id: 'detail', label: '歌曲详情', icon: <IconLyric width={14} height={14} />, onSelect: () => onOpenDetail(track) },
      reveal,
      {
        id: 'copy', label: '复制歌曲信息', icon: <IconLyric width={14} height={14} />,
        onSelect: () => { void navigator.clipboard?.writeText(`${track.title} - ${track.artist}`) },
      },
      { id: 'd2', label: '', divider: true, onSelect: () => {} },
      {
        id: 'remove', label: '从曲库移除', danger: true, icon: <IconTrash width={14} height={14} />,
        onSelect: () => void p.removeTrack(track.id),
      },
    ]
  }, [filtered, onOpenDetail, p])

  return (
    <div className={'page library-page' + (embedded ? ' embedded' : '')}>
      {/* 车机没有「上一级」——媒体库就是导轨上的顶级目的地，返回按钮只在桌面/手机出现 */}
      {onBack && !car && (
        <button className="ghost-btn lib-back" onClick={onBack}>← {backLabel}</button>
      )}
      <header className={'lib-head' + (embedded ? ' compact' : '')}>
        <div className="lib-head-left">
          {embedded ? <p className="lib-status">{statusText}</p> : <h1>{car ? '媒体库' : '本地音乐'}</h1>}
          {!embedded && <p className="lib-status">{statusText}</p>}
        </div>
        <div className="lib-actions">
          {/*
           * 车机（设计稿 11）：页头只有「标题 + 统计 + 分类胶囊」，桌面那排
           * 「扫描全部音乐 / 全盘扫描 / 添加文件夹 / 搜索框」在这里太吵。
           * 但扫描不能没有——车机导轨上没有「我的」入口，这里是唯一的落点，
           * 所以留两颗小的：重新扫描、添加文件夹（指定外接盘用）。
           * 「全盘扫描」在车里没有意义（会去翻系统分区），去掉。
           */}
          {car ? (
            <>
              <button className="ghost-btn" onClick={() => void p.scan('fast')} disabled={p.scanning}>
                <IconRefresh width={16} height={16} /> 重新扫描
              </button>
              {/* 安卓 / iOS 都没有系统文件夹选择器（`pick_music_folder` 在移动端
                  直接回错误），这颗按钮点下去只会什么都不发生 —— 干脆不出现。
                  用 `isDesktop` 判：`isTauri` 在 iOS 上也是 true。 */}
              {bridge.isDesktop && (
                <button className="ghost-btn" onClick={() => void addFolder()} disabled={p.scanning}>
                  <IconFolder width={16} height={16} /> 添加文件夹
                </button>
              )}
            </>
          ) : (
            <>
              <button className="primary-btn" onClick={() => void p.scan('fast')} disabled={p.scanning}>
                <IconRefresh width={14} height={14} /> {fastLabel}
              </button>
              <button className="ghost-btn" onClick={() => void p.scan('full')} disabled={p.scanning}
                title={bridge.isMac ? '扫描系统音乐文件夹和已添加的文件夹' : '扫描所有磁盘（自动跳过系统目录）'}>
                {fullLabel}
              </button>
              {bridge.isDesktop && (
                <button className="ghost-btn" onClick={() => void addFolder()} disabled={p.scanning}>
                  <IconFolder width={14} height={14} /> 添加文件夹
                </button>
              )}
              <div className="search-box">
                <IconSearch width={14} height={14} />
                <input
                  ref={searchRef}
                  className="text-input" placeholder={shell === 'desk' ? '搜索本地曲库（按 / 聚焦）' : '搜索本地曲库'}
                  value={query}
                  onChange={e => { queryTouched.current = true; setQuery(e.target.value) }}
                  onKeyDown={e => {
                    if (e.key === 'Escape' && query && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      clearSearch()
                    }
                  }}
                  aria-label="搜索本地曲库"
                />
                {query && (
                  <button type="button" className="icon-btn lib-query-clear" aria-label="清空曲库搜索"
                    onMouseDown={e => e.preventDefault()} onClick={clearSearch}>×</button>
                )}
              </div>
            </>
          )}
        </div>
      </header>

      {/* 分类 chip（设计稿 11）：触屏上先把「全部 / 收藏」分开，桌面不需要 */}
      {isCoarsePointer && (
        <div className="lib-chips" role="tablist" aria-label="曲库分类">
          <button role="tab" aria-selected={chip === 'all'}
            className={'lib-chip' + (chip === 'all' ? ' on' : '')} onClick={() => setChip('all')}>全部</button>
          <button role="tab" aria-selected={chip === 'fav'}
            className={'lib-chip' + (chip === 'fav' ? ' on' : '')} onClick={() => setChip('fav')}>
            收藏{favs.count > 0 ? <span className="num"> · {favs.count}</span> : null}
          </button>
        </div>
      )}

      {p.scanning && (
        <div className="scan-banner" role="status">
          <div className="scan-bar"><i style={{ width: progress && progress.found > 0 ? Math.min(96, (progress.parsed / Math.max(1, progress.found)) * 100) + '%' : '18%' }} /></div>
          <span className="scan-text">{progress?.currentDir || '正在扫描…'}</span>
        </div>
      )}

      {selectedTracks.length > 0 && (
        <div className="lib-batchbar" role="toolbar" aria-label="批量操作">
          <span className="bb-count">已选 <b className="num">{selectedTracks.length}</b> 首</span>
          <span className="bb-sep" aria-hidden="true" />
          <div className="bb-actions">
            <button className="bb-btn primary" onClick={() => p.playList(selectedTracks, 0)}>
              <IconPlay width={12} height={12} /> 播放
            </button>
            <button className="bb-btn" onClick={() => { queueToast(selectedTracks, p.queueState.queue, 'next'); p.addManyToQueue(selectedTracks, 'next') }}>
              <IconNext width={12} height={12} /> 下一首播放
            </button>
            <button className="bb-btn" onClick={() => { queueToast(selectedTracks, p.queueState.queue, 'end'); p.addManyToQueue(selectedTracks, 'end') }}>
              <IconPlus width={12} height={12} /> 加入播放列表
            </button>
            <button className="bb-btn" onClick={() => setAddTo(selectedTracks.map(t => t.id))}>
              <IconMusicNote width={12} height={12} /> 加入歌单
            </button>
            <button className="bb-btn" onClick={favSelected}>
              <IconPlus width={12} height={12} /> 收藏
            </button>
            <button className="bb-btn danger" onClick={() => void removeSelected()}>
              <IconTrash width={12} height={12} /> 从曲库移除
            </button>
          </div>
          <button className="icon-btn bb-clear" onClick={clearSel} aria-label="取消选择" title="取消选择 (Esc)">
            <IconClose width={13} height={13} />
          </button>
        </div>
      )}

      {p.library.length === 0 && !p.scanning && (
        <div className="empty-state">
          <div className="title">暂无本地音乐</div>
          <div className="empty-actions">
            <button className="primary-btn" onClick={() => void p.scan('fast')}><IconRefresh width={14} height={14} /> {fastLabel}</button>
            <button className="ghost-btn" onClick={() => void p.scan('full')}>{fullLabel}</button>
          </div>
        </div>
      )}

      {(p.scanning || p.library.length > 0) && (
        <>
          <div className="lib-table-head">
            <span className="col-check">
              <button
                className={'cbx' + (allChecked ? ' on' : '') + (someChecked ? ' half' : '')}
                role="checkbox" aria-checked={allChecked ? true : someChecked ? 'mixed' : false}
                aria-label={allChecked ? '取消全选' : '全选'}
                title={allChecked ? '取消全选' : '全选（Ctrl+A）'}
                onClick={toggleAll}
              >
                {allChecked ? <IconCheck width={10} height={10} /> : someChecked ? <i className="cbx-dash" /> : null}
              </button>
            </span>
            <span className="col-idx num">#</span>
            <span className="col-cover" />
            <span className="col-title">标题</span>
            <span className="col-artist">歌手 · 专辑</span>
            <span className="col-fmt">格式</span>
            <span className="col-dur">时长</span>
            <span className="col-more" />
          </div>
          <VList
            items={filtered}
            rowHeight={60}
            scrollParent={scrollParent}
            getKey={t => t.id}
            renderRow={(t, i) => (
              <TrackRow
                key={t.id}
                track={t}
                index={i}
                playing={cur?.id === t.id}
                checked={selected.has(t.id)}
                selecting={selected.size > 0}
                onCheck={() => toggleOne(t.id, i)}
                  onRowClick={e => onRowClick(t, i, e)}
                onDetail={() => onOpenDetail(t)}
                onMenu={e => {
                  /*
                   * 触摸屏没有右键：行内那颗「⋯」直接开底部动作面板（设计稿 06），
                   * 贴指针的 ContextMenu 在手机上经常被播放条挡住。
                   */
                  if (isCoarsePointer) { setSheet(t); return }
                  setMenu({ x: e.clientX, y: e.clientY, track: t })
                }}
                onHold={() => toggleOne(t.id, i)}
              />
            )}
            empty={<div className="empty-state">
              <div className="title">{query.trim() ? '没有匹配的歌曲' : chip === 'fav' ? '暂无本地收藏' : '暂无本地音乐'}</div>
              {query.trim() && <button className="link-btn" onClick={clearSearch}>清除搜索</button>}
            </div>}
          />
        </>
      )}

      {menu && (
        <ContextMenu
          x={menu.x} y={menu.y}
          items={buildMenu(menu.track, Math.max(0, filtered.findIndex(t => t.id === menu.track.id)))}
          onClose={() => setMenu(null)}
        />
      )}

      {/* 长按一行 → 底部面板（设计稿 06）。动作跟桌面右键菜单同一批数据，
          只是把「主操作」摊成一排圆钮，另一批留在下面的文字行里。 */}
      <ActionSheet
        open={!!sheet}
        title={sheet?.title ?? ''}
        sub={sheet ? [sheet.artist || '未知歌手', sheet.album, fmtTime(sheet.duration)].filter(Boolean).join(' · ') : ''}
        cover={sheet ? <Cover track={sheet} size={44} radius={10} /> : undefined}
        actions={sheet ? [
          { id: 'next', label: '下一首播放', icon: <IconNext width={20} height={20} />, onClick: () => { queueToast([sheet], p.queueState.queue, 'next'); p.addToQueue(sheet, 'next') } },
          {
            id: 'fav', label: '收藏',
            icon: favs.has(sheet.id) ? <IconHeartFilled width={20} height={20} /> : <IconHeart width={20} height={20} />,
            on: favs.has(sheet.id),
            onClick: () => { void favs.toggle(favRecOf(sheet)) },
          },
          { id: 'addpl', label: '添加到歌单', icon: <IconMusicNote width={20} height={20} />, onClick: () => setAddTo([sheet.id]) },
          { id: 'queue', label: '加入队列', icon: <IconPlus width={20} height={20} />, onClick: () => { queueToast([sheet], p.queueState.queue, 'end'); p.addToQueue(sheet, 'end') } },
          { id: 'detail', label: '歌曲详情', icon: <IconLyric width={20} height={20} />, onClick: () => onOpenDetail(sheet) },
        ] : []}
        rows={sheet ? [
          { id: 'play', label: '立即播放', chevron: true, onClick: () => p.playList(filtered, Math.max(0, filtered.findIndex(t => t.id === sheet.id))) },
          { id: 'copy', label: '复制歌曲信息', chevron: true, onClick: () => { void navigator.clipboard?.writeText(`${sheet.title} - ${sheet.artist}`) } },
          { id: 'rm', label: '从曲库移除', danger: true, onClick: () => void p.removeTrack(sheet.id) },
        ] : []}
        onClose={() => setSheet(null)}
      />

      <AddToPlaylistDialog
        open={!!addTo}
        trackIds={addTo ?? []}
        tracks={addTo ? selectedTracks.filter(t => addTo.includes(t.id)) : undefined}
        onClose={() => setAddTo(null)}
        onDone={text => toast(text, { ok: true })}
      />
    </div>
  )
}

function TrackRow({ track, index, playing, checked, selecting, onCheck, onHold, onRowClick, onDetail, onMenu }: {
  track: LocalTrack
  index: number
  playing: boolean
  checked: boolean
  /** 当前是否处于多选态：只有这时才把行首复选框放出来（见 handoff.css 手机段） */
  selecting: boolean
  onCheck(): void
  /** 长按：触摸屏上进多选（手机上复选框默认不显示，长按是唯一入口） */
  onHold?(): void
  onRowClick(e: React.MouseEvent): void
  onDetail(): void
  onMenu(e: React.MouseEvent): void
}) {
  return (
    <div
      className={'track-row' + (playing ? ' playing' : '') + (checked ? ' selected' : '') + (selecting ? ' selecting' : '') + (index % 2 === 1 ? ' zebra' : '')}
      {...longPressProps(() => (onHold ? onHold() : onCheck()))}
      onClick={e => { if (consumeLongPress()) return; onRowClick(e) }}
      /* 手机上快速点两下「播放」会被当成双击直接跳详情——手指场景不需要双击 */
      onDoubleClick={isCoarsePointer ? undefined : onDetail}
      onContextMenu={e => { e.preventDefault(); onMenu(e) }}
      title={isCoarsePointer ? '单击播放 · 长按多选' : '单击播放 · 双击查看详情 · 长按多选 · 右键更多操作'}
    >
      <span className="col-check">
        <button
          className={'cbx' + (checked ? ' on' : '')}
          role="checkbox" aria-checked={checked}
          aria-label={(checked ? '取消选择 ' : '选择 ') + track.title}
          onClick={e => { e.stopPropagation(); onCheck() }}
        >
          {checked && <IconCheck width={10} height={10} />}
        </button>
      </span>
      <span className="col-idx">
        {playing
          ? <span className="eq-mini" aria-hidden="true"><i /><i /><i /></span>
          : <span className="num idx-t">{String(index + 1).padStart(2, '0')}</span>}
      </span>
      <Cover track={track} size={48} radius={10} />
      <span className="col-title"><span className="t-name">{track.title}</span></span>
      <span className="col-artist">{track.artist} · {track.album}</span>
      <span className="col-fmt"><span className="pill">{track.format}</span></span>
      <span className="col-dur num">{fmtTime(track.duration)}</span>
      <button
        className="row-more icon-btn"
        aria-label={'更多操作：' + track.title}
        onClick={e => { e.stopPropagation(); onMenu(e) }}
      >
        <svg width="16" height="16" viewBox="0 0 18 18" fill="none" aria-hidden="true">
          <g fill="currentColor"><circle cx="4" cy="9" r="1.3" /><circle cx="9" cy="9" r="1.3" /><circle cx="14" cy="9" r="1.3" /></g>
        </svg>
      </button>
    </div>
  )
}

function relTime(ms: number): string {
  const diff = Date.now() - ms
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return min + ' 分钟前'
  const h = Math.floor(min / 60)
  if (h < 24) return h + ' 小时前'
  return Math.floor(h / 24) + ' 天前'
}
