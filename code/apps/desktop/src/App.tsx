/**
 * 应用根组件：启动页 → 主界面（侧栏 + 页面 + 播放条 + 队列抽屉 + 详情面板 + 沉浸式播放页）。
 * 启动页不阻塞初始化：主题/曲库加载在 Provider 内并行进行。
 *
 * 交互与主流播放器对齐：
 *   点播放条封面/标题 → 展开沉浸式播放页（不再单独做一个「正在播放」标签页）
 *   侧栏只有 本地音乐 / 导入歌单 / 设置
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { activeLyricIndex, type LocalTrack } from '@shuyin/core'
import { PAGE_ORDER, usePageSwipe } from './lib/pageSwipe'
import { Splash } from './components/Splash'
import { TitleBar } from './components/TitleBar'
import { PlayBar, QueueDrawer, Sidebar, TabletDock, type Page } from './components/Shell'
import { TrackDetail } from './components/TrackDetail'
import { ImmersivePlayer } from './components/ImmersivePlayer'
import { SpectrumEdges } from './components/SpectrumLayer'
import { HomePage } from './pages/HomePage'
import { FavPage } from './pages/FavPage'
import { HistoryPage } from './pages/HistoryPage'
import { LibraryPage } from './pages/LibraryPage'
import { LocalPlaylistPage } from './pages/LocalPlaylistPage'
import { SearchPage } from './pages/SearchPage'
import { PlaylistSquarePage } from './pages/PlaylistSquarePage'
import { PlaylistDetailPage } from './pages/PlaylistDetailPage'
import type { PlatformSource } from '@shuyin/lx-provider'
import { PlaylistImportPage } from './pages/PlaylistImportPage'
import { SettingsPage } from './pages/SettingsPage'
import { DownloadsPage } from './pages/DownloadsPage'
import { usePlayer } from './lib/PlayerProvider'
import { useSpectrumStyle } from './lib/spectrumStyle'
import { useIslandPinned, useSpectrumOn } from './lib/uiPrefs'
import { useSpectrumPos } from './lib/spectrumPos'
import { useTheme } from './lib/ThemeProvider'
import { bridge, isAndroid, type IncomingFile } from './lib/bridge'
import { parseDeeplink, resolveDeeplink } from './lib/deeplink'
import { toLocalTrack } from './lib/online'
import { isIOS, useShell } from './lib/shellMode'
import { statPing } from './lib/stats'
import { enforceCacheQuota, repairMediaIndex } from './lib/audioCache'
import { onNative, setBackHandler } from './lib/native/android'
import { confirm } from './lib/confirm'
import { pushIncomingPlaylist, isPlaylistFile } from './lib/incoming'
import { sourceManager } from './lib/online'
import { desktopLyrics } from './lib/desktopLyrics'
import { lineSpan } from './lib/smoothClock'
import { musicDesk } from './lib/musicDesk'
import { coverUrlOf } from './lib/coverUrl'
import { syncFullscreen, toggleFullscreen } from './lib/fullscreen'
import { trayMenu } from './lib/trayMenu'
import { lyricColorValue, setLyricColor, useLyricColor, type LyricsColorId } from './lib/lyricsColor'
import { getLyricsLayout, setLyricsLayout } from './lib/lyricsLayout'
import { KEYS, settings } from './lib/settings'
import { toggleMainWindow, useGlobalHotkeys } from './lib/hotkeys'
import { favRecOf, toggleFav, useFavs } from './lib/favTracks'
import { toast } from './lib/toast'
import { ToastHost } from './components/ToastHost'
import { ShareSheetHost } from './components/ShareSheet'
import { ConfirmHost } from './components/ConfirmHost'
import { UpdateDialog } from './components/UpdateDialog'
import { autoCheckUpdate, openDownload, skipVersion, type UpdateInfo } from './lib/update'
import { useEdgeBack } from './lib/edgeBack'
import { resyncScroll } from './lib/scrollFix'

/**
 * 一个在线歌单的定位信息（平台 + id + 名字）。
 *
 * `id` 也可能是 `rank:xxx`（排行榜）——平台层用前缀分流，上层不用区分。
 * `cover` 只是兜底：有的平台详情接口不回封面（酷狗榜单），拿列表里那一份顶上。
 */
type PlRef = { source: PlatformSource; id: string; name: string; cover?: string }

/** 保留五个等宽位置，按需挂载内容。访问后保留表单、搜索结果和滚动位置。 */
function PageSlot({ name, active, near, swipe, children }: {
  name: Page
  active: boolean
  near: boolean
  swipe: boolean
  children: React.ReactNode
}) {
  const needed = active || (swipe && near)
  const [mounted, setMounted] = useState(needed)
  useEffect(() => { if (needed) setMounted(true) }, [needed])
  return (
    <section className="page-slot" data-page={name} data-near={near || undefined} data-active={active || undefined}>
      {(needed || mounted) && children}
    </section>
  )
}

export function App() {
  const th = useTheme()
  /** 形态：桌面 / 平板 / 手机 / 车机（见 lib/shellMode.ts） */
  const shell = useShell()
  const p = usePlayer()
  const [showSplash, setShowSplash] = useState(true)
  const [firstLaunch, setFirstLaunch] = useState<boolean | null>(null)
  const [page, setPage] = useState<Page>('home')
  /** 正在看的本地歌单（在「我的」之上打开） */
  const [localPl, setLocalPl] = useState<string | null>(null)
  /**
   * 「我的」里点开本地音乐横条后，曲库作为子页打开。
   * 车机导轨只有四格（正在播放 / 媒体库 / 搜索 / 设置），没有「我的」这个入口，
   * 所以开机直接落在曲库上——不然第一屏永远是那张没有入口的仪表盘。
   */
  /* `'all'` = 全部，`'fav'` = 收藏（「我的歌单」第一张卡「我喜欢的音乐」点进来落这里） */
  const [homeLib, setHomeLib] = useState<false | 'all' | 'fav'>(false)
  /** 「我喜欢的音乐」页（收藏的歌曲）：挂在「我的」上面，和曲库子页同级 */
  const [homeFav, setHomeFav] = useState(false)
  const [homeHist, setHomeHist] = useState(false)
  /**
   * 在线歌单详情。`from` 记住「从哪儿点进来的」：
   * 搜索页点进来返回搜索页，；「我的 → 收藏的歌单」点进来返回「我的」——
   * 以前两种入口都走 nav('search')，用户点了自己收藏的歌单会被甩到在线搜索页。
   * v0.5.5 起又多了一个 `square`：歌单广场里点开的歌单，返回时回广场（不是搜索页）。
   */
  const [onlinePl, setOnlinePl] = useState<(PlRef & { from: 'home' | 'search' | 'square' }) | null>(null)
  const homeDetail = onlinePl?.from === 'home' ? onlinePl : null
  const searchDetail = onlinePl?.from === 'search' ? onlinePl : null
  const squareDetail = onlinePl?.from === 'square' ? onlinePl : null
  /** 歌单广场 → 「导入歌单」：导入页现在挂在广场下面，不再是侧栏独立入口 */
  const [plImport, setPlImport] = useState(false)
  const [queueOpen, setQueueOpen] = useState(false)
  const [detail, setDetail] = useState<LocalTrack | null>(null)
  const [nowOpen, setNowOpen] = useState(false)
  /** 有新版本时这里放更新信息，弹窗就靠它开 */
  const [upd, setUpd] = useState<UpdateInfo | null>(null)
  const [specStyle] = useSpectrumStyle()
  const [specOn] = useSpectrumOn()
  const [specPos] = useSpectrumPos()
  /* 顶部频谱是覆盖层，内容区得往下让一截，否则会压住页面大标题 */
  useEffect(() => {
    const root = document.documentElement
    const v = specPos === 'top' ? '28px' : '0px'
    /* 值没变就别写：`html` 上写自定义属性会让整棵文档重算样式 */
    if (root.style.getPropertyValue('--sy-sedge-top') !== v) {
      root.style.setProperty('--sy-sedge-top', v)
    }
  }, [specPos])
  const [lyricsOn, setLyricsOn] = useState(false)
  const [lyricColor] = useLyricColor()
  /** 上次停留的页面（启动后恢复） */
  const pageHydrated = useRef(false)
  const nav = useCallback((p: Page) => {
    pageHydrated.current = true
    // 换页时收起本地歌单详情：它挂在「我的」上面
    if (p !== 'home') {
      setLocalPl(null)
      setHomeLib(false)
    }
    // 挂在某个页面「上面」的在线歌单详情，离开那个页面就一并收起，
    // 回来还是干净的列表页（以前只处理了「我的」，广场的详情会残留）
    setOnlinePl(v => (v && (v.from === 'home' || v.from === 'square') ? null : v))
    // 点侧栏「歌单广场」永远回到广场首页，不要停在「导入歌单」子页
    setPlImport(false)
    setPage(p)
    void settings.set(KEYS.uiPage, p)
  }, [])
  /*
   * 切页后重建活跃页内的滚动层（2026-12-26 用户反馈：iPhone 端搜索列表、歌单
   * 列表上半部分和下半部分都滑不动，但点击正常）。
   *
   * 根因：`.page-slot` 上的 `content-visibility: auto`（pages.css，为避免横滑时
   * WebContent 进程被系统回收）会让非活跃页跳过渲染。页面从非活跃切回活跃时，
   * WebKit 不会自动重算内部滚动容器的「可滚动区域」（scrollHeight 缓存不更新），
   * 结果容器以为内容不超出视口、可滚动范围归零——手指怎么推都不滚，但点击
   * （不依赖 scrollHeight）一切正常。上半部分和下半部分都滑不动，说明整条
   * 列表的滚动层都没建起来，不是某一段的边界问题。
   *
   * 修法：切页后对当前活跃 slot 内所有 `overflow-y: auto/scroll` 的容器调
   * `resyncScroll`（关开 overflowY，强制 WebKit 重建滚动层）。只在切页那一刻
   * 做一次，不碰 touchmove 里的兜底（那个已在 2026-12-04 停用，会和浏览器
   * 自己的滚动打架造成卡顿）。
   */
  useEffect(() => {
    if (shell !== 'phone' && shell !== 'tablet') return
    const host = pageHost.current
    if (!host) return
    const slot = host.querySelector<HTMLElement>(`.page-slot[data-active='true']`)
    if (!slot) return
    const scrollers = slot.querySelectorAll<HTMLElement>(
      '.sr-list, .plp-list, .q-list, .lib-table, .vlist, .detail-body',
    )
    scrollers.forEach(el => resyncScroll(el))
  }, [page, shell])
  /**
   * 左右滑切页面（只给手机竖屏，见 lib/pageSwipe.ts）。
   *
   * 顺序跟底部 dock 一致；开着子页面时**不接管**——那些页面里横向手势
   * 是列表自己的事，滑一下就换页会让人莫名其妙地退出当前页。
   *
   * 位移与「谁跟手」全在 pageSwipe 里做完：它直接写 `.page-track` 的
   * transform，五页一起走，所以手指拖到哪，下一屏就跟到哪。
   * 这里只负责「真的换页」（`onStep`）。
   */
  const pageHost = useRef<HTMLElement>(null)
  const pageTrack = useRef<HTMLDivElement>(null)
  const pageIdx = PAGE_ORDER.indexOf(page as (typeof PAGE_ORDER)[number])
  /** 当前页或左右相邻页：横滑时可能被露出来的两屏必须保持渲染（见 pages.css 的 content-visibility） */
  const slotProps = (name: Page) => ({
    name, active: page === name, near: Math.abs(PAGE_ORDER.indexOf(name) - pageIdx) <= 1,
    swipe: shell === 'phone' || shell === 'tablet',
  })
  const stepBySwipe = useCallback((dir: -1 | 1) => {
    const i = PAGE_ORDER.indexOf(page as (typeof PAGE_ORDER)[number])
    const next = PAGE_ORDER[i + dir]
    if (next) nav(next)
  }, [page, nav])
  usePageSwipe({
    enabled:
      shell === 'phone' &&
      !nowOpen && !queueOpen &&
      !homeDetail && !localPl && !homeLib && !homeFav &&
      !plImport && !squareDetail && !searchDetail,
    host: pageHost,
    track: pageTrack,
    index: pageIdx,
    atStart: pageIdx <= 0,
    atEnd: pageIdx < 0 || pageIdx >= PAGE_ORDER.length - 1,
    onStep: stepBySwipe,
  })
  /** 播放器上下文每次快照刷新都会变，事件监听里通过 ref 取最新值 */
  const pRef = useRef(p)
  pRef.current = p

  useEffect(() => {
    // 关键：这里绝不能让异常冒出去——firstLaunch 卡在 null 会让整个界面渲染成空白页。
    let alive = true
    const watchdog = window.setTimeout(() => {
      // 兜底：存储层若卡住（插件未就绪 / 文件锁），1.2s 后按「非首次启动」继续
      if (alive) setFirstLaunch(v => v ?? false)
    }, 1200)
    ;(async () => {
      let launched = false
      try {
        launched = !!(await settings.get<boolean>(KEYS.launched))
      } catch (e) {
        console.warn('[疏音] 读取设置失败，按首次启动处理', e)
      }
      if (!alive) return
      window.clearTimeout(watchdog)
      setFirstLaunch(!launched)
      if (!launched) {
        settings.set(KEYS.launched, true).catch(() => { /* 写不进去也不该拦住启动 */ })
      }
    })()
    return () => { alive = false; window.clearTimeout(watchdog) }
  }, [])

  /* 上次停在哪个页面，这次继续停在那里 */
  useEffect(() => {
    void settings.get<string>(KEYS.uiPage).then(v => {
      // 在线歌单详情不参与恢复：它依赖一次网络请求，开局弹出来会很突兀
      // v0.5 起「本地音乐」并进「我的」：老存档里的 library 映射过去
      const next = v === 'library' ? 'home' : v
      if (!pageHydrated.current && (next === 'home' || next === 'search' || next === 'playlist' || next === 'downloads' || next === 'settings')) setPage(next)
      pageHydrated.current = true
    })
  }, [])

  /* 全屏状态启动时对齐一次（上次退出时若在全屏，进来按钮图标要一致） */
  useEffect(() => { void syncFullscreen() }, [])

  /*
   * 启动 1 分钟后看一眼缓存配额（桌面 5G / 手机 2G）。
   *
   * 放这么晚是有意的：启动那几十秒在扫描曲库、恢复队列、取热身链，
   * 这时候再起一轮目录扫描 + 删除只是添堵。而且离线/弱网时这个函数
   * 自己会直接返回（缓存是唯一歌源，不许动），不需要这里判。
   */
  useEffect(() => {
    const t = window.setTimeout(() => {
      void repairMediaIndex()
      void enforceCacheQuota()
    }, 60_000)
    return () => window.clearTimeout(t)
  }, [])

  /* 窗口最小尺寸（1120×680，按 CSS px 算）。
     Tauri's min_inner_size 用的是系统逻辑缩放（这台机器 1.5），而 webview 的
     devicePixelRatio 是 1.71 —— 两者不等，直接用逻辑值算出来的下限比布局需要的小一截，
     窗口还是能拖到把两列挤扁。所以下限由前端上报 dpr，后端按物理像素设。 */
  useEffect(() => {
    const t = window.setTimeout(() => {
      void bridge.invoke('apply_min_size', { dpr: window.devicePixelRatio }).catch(() => { /* ignore */ })
    }, 600)
    return () => window.clearTimeout(t)
  }, [])

  /* ---------- 桌面歌词 ---------- */

  // 任务栏冷启动时可能一次送来多次切换。按上次窗口操作的结果顺序执行，
  // 否则两次点击都读到同一个 React 状态，窗口会连开两次。
  const lyricsRequests = useRef(Promise.resolve(false))
  const changeLyrics = useCallback((action: 'open' | 'close' | 'toggle') => {
    // 手机悬浮歌词由原生侧管理。
    if (isAndroid || isIOS) return
    lyricsRequests.current = lyricsRequests.current.then(async visible => {
      const show = action === 'toggle' ? !visible : action === 'open'
      try {
        if (show) await desktopLyrics.open()
        else if (action === 'close') await desktopLyrics.close()
        else await desktopLyrics.hide()
        setLyricsOn(show)
        await settings.set(KEYS.lyricsOn, show)
        return show
      } catch {
        toast(show ? '桌面歌词打开失败' : '桌面歌词关闭失败', { bad: true })
        return visible
      }
    })
  }, [])
  const toggleLyrics = useCallback(() => changeLyrics('toggle'), [changeLyrics])

  /* 上次开着桌面歌词，这次启动继续开着 */
  useEffect(() => {
    void settings.get<boolean>(KEYS.lyricsOn).then(v => { if (v) changeLyrics('open') })
  }, [changeLyrics])

  /* 主窗口 → 歌词窗口：400ms 推一次，行切换与进度都能跟上 */
  const liveRef = useRef({ p, th, hl: lyricColor })
  liveRef.current = { p, th, hl: lyricColor }
  useEffect(() => {
    if (!lyricsOn) return
    const send = () => {
      const { p: pl, th: theme, hl } = liveRef.current
      const t = pl.current
      const lines = pl.lyrics?.lines ?? []
      const position = pl.getPosition()
      const i = lines.length ? activeLyricIndex(lines, position) : -1
      const dur = pl.snapshot.duration || t?.duration || 0
      const cur = i >= 0 ? lines[i] : null
      const nx = i >= 0 ? lines[i + 1] : undefined
      const lineStart = cur?.time ?? 0
      const lineEnd = cur ? lineStart + lineSpan(Array.from(cur.text).length, lineStart, nx?.time ?? 0, dur) : 0
      void desktopLyrics.push({
        title: t?.title ?? '',
        artist: t?.artist ?? '',
        playing: pl.snapshot.playing,
        line: cur?.text ?? '',
        next: nx?.text ?? '',
        lineStart,
        lineEnd,
        progress: dur > 0 ? Math.min(1, position / dur) : 0,
        hasLyrics: lines.length > 0,
        hl: lyricColorValue(hl),
        accent: theme.tokens.accent,
        text: theme.tokens.textPrimary,
      })
    }
    send()
    const id = window.setInterval(send, 400)
    return () => window.clearInterval(id)
  }, [lyricsOn])

  /*
   * 换歌 / 歌词变化 → 推一次整份歌词。
   * 桌面歌词窗口自己按「插值后的位置」查行，换句不再跟着这 400ms 的推送走，
   * 否则歌词窗口换句最多晚 0.4 秒，染色自然也就慢半拍。
   */
  const pushDoc = useCallback(() => {
    const pl = pRef.current
    const t = pl.current
    const lines = pl.lyrics?.lines ?? []
    void desktopLyrics.pushDoc({ key: t?.id ?? '', lines })
  }, [])
  useEffect(() => {
    if (!lyricsOn) return
    pushDoc()
  }, [lyricsOn, p.lyrics, p.current?.id, pushDoc])

  /* 歌词窗口 → 主窗口的控制 */
  useEffect(() => desktopLyrics.onAction((a, payload) => {
    const pl = pRef.current
    if (a === 'playpause') pl.togglePlay()
    else if (a === 'next') pl.next()
    else if (a === 'prev') pl.prev()
    else if (a === 'sync') pushDoc()
    else if (a === 'color' && typeof payload?.id === 'string') setLyricColor(payload.id as LyricsColorId)
    // 歌词窗口里拖边缘 / 点 A± 改了宽窄字号：主窗口跟着更新（存档已由歌词窗口写好）
    else if (a === 'layout' && typeof payload?.width === 'number' && typeof payload?.fontSize === 'number') {
      setLyricsLayout({
        width: payload.width,
        fontSize: payload.fontSize,
        bg: typeof payload?.bg === 'number' ? payload.bg : getLyricsLayout().bg,
      }, false)
    }
    else if (a === 'close') changeLyrics('close')
  }), [pushDoc, changeLyrics])

  /* 托盘和 Windows 任务栏共用播放队列及桌面歌词开关。 */
  const handlePlayerAction = useCallback((a: string) => {
    const pl = pRef.current
    if (a === 'playpause') pl.togglePlay()
    else if (a === 'next') pl.next()
    else if (a === 'prev') pl.prev()
    else if (a === 'settings') nav('settings')
    else if (a === 'lyrics') toggleLyrics()
  }, [nav, toggleLyrics])
  useEffect(() => desktopLyrics.onTrayAction(handlePlayerAction), [handlePlayerAction])
  useEffect(() => {
    if (p.ready) return desktopLyrics.onTaskbarAction(handlePlayerAction)
  }, [p.ready, handlePlayerAction])

  /* 托盘菜单要显示「在放什么」：标题/歌手/封面只有前端知道，换歌时上报一次 */
  useEffect(() => {
    if (!bridge.isTauri) return
    void trayMenu.setMeta({
      title: p.current?.title ?? '',
      artist: p.current?.artist ?? '',
      cover: p.current?.cover ?? '',
      index: p.queueState.queue.length ? p.queueState.index + 1 : 0,
      total: p.queueState.queue.length,
    })
  }, [p.current?.id, p.current?.title, p.current?.artist, p.current?.cover, p.queueState.index, p.queueState.queue.length])

  /* ---------- 音乐桌面（铺满主屏的壁纸式音乐屏） ---------- */

  const [deskOn, setDeskOn] = useState(false)
  const [islandOn, setIslandOn] = useState(false)
  const [pinned, setPinned] = useIslandPinned()
  const favorite = useFavs().has(p.current?.id ?? '')
  // 保持窗口事件订阅稳定，收藏、置顶和切歌时 ready 都能拿到最新状态。
  const islandState = { pinned, favorite, reducedMotion: th.reducedMotion }
  const islandRef = useRef({ islandOn, islandState })
  islandRef.current = { islandOn, islandState }
  const islandBusy = useRef(false)
  const changeIsland = useCallback(async (enabled: boolean) => {
    if (!bridge.isDesktop || islandBusy.current) return
    islandBusy.current = true
    try {
      await bridge.invoke('desktop_island_set', { enabled })
      setIslandOn(enabled)
      void settings.set(KEYS.desktopIsland, enabled)
    } catch {
      toast(enabled ? '桌面灵动岛打开失败' : '桌面灵动岛关闭失败')
    } finally {
      islandBusy.current = false
    }
  }, [])
  useEffect(() => {
    if (!bridge.isDesktop) return
    let alive = true
    void settings.get<boolean>(KEYS.desktopIsland).then(v => {
      if (alive && v) void changeIsland(true)
    })
    return () => { alive = false }
  }, [changeIsland])
  const deskOnRef = useRef(false)
  deskOnRef.current = deskOn

  /** 「音乐锁屏」是否开着：开着时桌面窗是置顶全屏时钟，关掉恢复壁纸层 */
  const [lockOn, setLockOn] = useState(false)
  const lockRef = useRef(false)

  const openDesk = useCallback(async (reveal = true) => {
    // 只有 WorkerW 壁纸一种形态（嵌在桌面图标后面，图标保留、Win+D 收不走）
    try {
      await musicDesk.open('bottom')
    } catch {
      toast('音乐桌面打开失败', { bad: true })
      return
    }
    setDeskOn(true)
    void settings.set(KEYS.deskOn, true)
    /*
     * **不再把主窗口藏起来**（2026-12-27 用户反馈）。
     *
     * 以前这里为了「让用户看见壁纸层」调了 `hide_main`：主窗口一点就消失，
     * 看起来像「点了个按钮把应用/音乐关了」。用户明确不要这个行为——
     * 音乐桌面照常开（按钮亮起），主窗口留在原地，想看得自己最小化。
     * 既然界面不会有别的变化，这里用一条 toast 把结果说清楚。
     */
    if (reveal) toast('音乐桌面已开启 · 最小化窗口即可看到', { ok: true, ms: 3200 })
  }, [])

  const closeDesk = useCallback(async () => {
    try {
      await musicDesk.close()
    } catch {
      toast('音乐桌面关闭失败', { bad: true })
      return
    }
    setDeskOn(false)
    void settings.set(KEYS.deskOn, false)
  }, [])

  const toggleDesk = useCallback(() => {
    if (deskOnRef.current) void closeDesk()
    else void openDesk()
  }, [openDesk, closeDesk])

  /* 上次开着，这次继续开着：它是「挂着不动」的东西，不该每次重新点一遍。
     注意这里不能把主窗口让开（reveal=false）——否则每次启动主窗口都自己消失。 */
  useEffect(() => {
    void settings.get<boolean>(KEYS.deskOn).then(v => { if (v) void openDesk(false) })
  }, [openDesk])

  /**
   * 推给音乐桌面窗口的那一份。
   *
   * 只推曲目信息、歌词、播放开关与灵动岛状态，**进度不推**：
   * 窗口自己订阅 Rust 的 `player://state`（每 250ms 一次），
   * 主窗口最小化、JS 被节流时，桌面屏上的歌词仍然跟着声音走。
   */
  const pushDesk = useCallback((force = false) => {
    // force：音乐锁屏刚顶上来的那次，桌面窗可能原本没开着，不能被 deskOn 拦
    if (!force && !deskOnRef.current && !lockRef.current && !islandRef.current.islandOn) return
    const pl = pRef.current
    const t = pl.current
    void musicDesk.push({
      ...islandRef.current.islandState,
      key: t?.id ?? '',
      index: pl.queueState.index,
      title: t?.title ?? '',
      artist: t?.artist ?? '',
      album: t?.album ?? '',
      // 本地封面是磁盘路径，必须过 coverUrlOf（asset 协议），否则 img 静默裂图
      cover: t ? (coverUrlOf(t.cover) || '') : '',
      duration: t?.duration ?? 0,
      playing: pl.snapshot.playing,
      lines: pl.lyrics?.lines ?? [],
    })
  }, [])

  useEffect(() => {
    if (!deskOn && !lockOn && !islandOn) return
    pushDesk()
  }, [deskOn, lockOn, islandOn, p.current?.id, p.current?.cover, p.lyrics, p.snapshot.playing,
    p.queueState.index, favorite, pinned, th.reducedMotion, pushDesk])

  /* 音乐锁屏独立于音乐桌面。进入时推一次数据，若新窗口还没订阅，收到 ready 后再同步。 */
  useEffect(() => musicDesk.onAutoLock(on => {
    lockRef.current = on
    setLockOn(on)
    if (on) pushDesk(true)
  }), [pushDesk])

  /* 音乐桌面窗口 → 主窗口 */
  useEffect(() => musicDesk.onAction((a, payload) => {
    const pl = pRef.current
    // 窗口刚加载完时主窗口可能已经推过了（那时 WebView 还没就绪），补推一次
    if (a === 'ready') { pushDesk(); return }
    if (a === 'close-island') { void changeIsland(false); return }
    if (a === 'pin-island' && typeof payload.pinned === 'boolean') {
      setPinned(payload.pinned)
      return
    }
    if (a === 'favorite') {
      // 切歌时来自旧画面的点击不能落在下一首。统一由主窗口写入完整收藏记录。
      const t = pl.current
      if (t?.id && t.id === payload.key) void toggleFav(favRecOf(t))
      else pushDesk()
      return
    }
    if (a === 'island-closed') {
      setIslandOn(false)
      void settings.set(KEYS.desktopIsland, false)
      return
    }
    if (a === 'playpause') pl.togglePlay()
    else if (a === 'next') pl.next()
    else if (a === 'prev') pl.prev()
    else if (a === 'seek') {
      if (payload.key != null && payload.key !== pl.current?.id) return
      const sec = Number(payload?.sec)
      if (Number.isFinite(sec)) pl.seek(Math.max(0, sec))
    } else if (a === 'close') {
      // 音乐锁屏里的 × / Esc：只退出锁屏（回到壁纸层），不收起窗口
      if (lockRef.current) { void musicDesk.exitLock(); return }
      // 从桌面屏上收起：把主窗口叫回来，否则用户会面对一块空桌面
      void closeDesk()
      void bridge.invoke('show_main')
    } else if (a === 'open-main') {
      void bridge.invoke('show_main')
    }
  }), [pushDesk, closeDesk, changeIsland, setPinned])

  /* ---------- 触摸按压反馈 ----------
   * 安卓上「点了毫无反应」的真因不是样式不够，而是 WebView 里 `:active`
   * 对很多元素根本不会触发（尤其是带子元素的按钮、列表行——手指按在图标上时
   * 命中的是 svg，不是 button）。这里在捕获阶段统一给最近的可点元素挂 `.press`，
   * 抬手就摘掉；样式只写在 `html[data-shell='phone'|'tablet'|'car']` 下，
   * 桌面端连监听都不装。
   *
   * iOS 的 WKWebView 同样有「:active 不触发」的毛病（WKWebView 的
   * touchstart 默认不带可点击判定），iPhone 上必须有同一层反馈，
   * 否则就是「点了像没点」。
   */
  useEffect(() => {
    if (!(isAndroid || isIOS)) return
    /*
     * 覆盖面按「手指真会按到的东西」排：按钮、底栏、列表行、封面卡、评论行。
     * 列表行和卡片在 CSS 里走**背景压深**而不是缩放（见 handoff.css 的 .press 段）：
     * 整行缩 0.96 会连文字一起抖，看着像掉帧。
     */
    const SEL = 'button, .sb-item, .track-row, .sr-row, .pl-row, .sq-card, .home-card,'
      + ' .sr-card-wrap, .pl-card, .cm-row, .pb-left, .lib-chip, .plat-chip, .imm-act,'
      + ' .imm-tag, .imm-pagedot, .chip'
    let cur: HTMLElement | null = null
    let startX = 0, startY = 0
    const clear = () => {
      if (!cur) return
      cur.classList.remove('press')
      cur = null
    }
    const down = (e: PointerEvent) => {
      clear()
      const el = (e.target as Element | null)?.closest?.(SEL) as HTMLElement | null
      if (!el || el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return
      cur = el
      el.classList.add('press')
    }
    /*
     * 滑动时不能留着按压高亮：手指按下会挂 .press，但 iOS WKWebView / 安卓
     * WebView 在滚动手势接管后**常常不发 pointercancel**，只靠 pointerup 摘，
     * 就会出现「滑列表时手指按住那一行一直亮着 / 变背景」——用户 2026-12-02
     * 在 iPhone 上多次复现。touchmove 是滚动期间唯一还在持续发货的信号
     * （见 lib/longPress.ts 的同一结论），位移超过 slop 就当滑动、立即摘掉。
     * passive + capture，不拦浏览器滚动。
     */
    const ts = (e: TouchEvent) => {
      const t = e.touches[0]
      if (!t) return
      startX = t.clientX
      startY = t.clientY
    }
    const tm = (e: TouchEvent) => {
      if (!cur) return
      const t = e.touches[0]
      if (!t) return
      const dx = t.clientX - startX, dy = t.clientY - startY
      if (dx * dx + dy * dy > 12 * 12) clear()
    }
    document.addEventListener('pointerdown', down, true)
    document.addEventListener('pointerup', clear, true)
    document.addEventListener('pointercancel', clear, true)
    document.addEventListener('touchstart', ts, { capture: true, passive: true })
    document.addEventListener('touchmove', tm, { capture: true, passive: true })
    return () => {
      document.removeEventListener('pointerdown', down, true)
      document.removeEventListener('pointerup', clear, true)
      document.removeEventListener('pointercancel', clear, true)
      document.removeEventListener('touchstart', ts, true)
      document.removeEventListener('touchmove', tm, true)
      clear()
    }
  }, [])

  /*
   * 滚动兜底**已停用**（2026-12-04）。
   *
   * 原来在 touchmove 里判「走了 32px 而 scrollTop 没动」就接管跟手。实测日志
   * （batch8）里这条在**正常滚动**时也疯狂命中——iOS 的 scrollTop 是下一帧才提交的，
   * touchmove 同步读到的还是旧值，于是每一次上滑都被判成「浏览器没给我们滚」，
   * 随后 `resyncScroll`（关开 overflowY = 重建滚动层）+ 写 scrollTop 和浏览器
   * 自己的滚动互相打架，表现就是「往下滑能滑但很卡」。用户原话：
   * 「歌单列表滑动又回来卡顿了，你别又改了往上滑滑不动」。
   *
   * 「只能单向滑」的真病根是 `.page` 上那条 `-webkit-overflow-scrolling: touch`
   * （老式 UIScrollView 不可嵌套），已经撤掉了，这里不需要再补。
   * `resyncScroll` 仍然保留，只在**数据整体换掉**时修一次（那时候本来就要重排）。
   */

  /* ---------- 检查更新 ----------
   * 启动后再查，先把首屏和曲库扫描让出来，别跟它们抢带宽。
   *
   * **必须重试**：冷启动那几秒 WebView 刚起来、网卡可能刚从休眠里醒，
   * 第一次 `net_request` 失败率不低。只查一次的话现象就是用户报的
   * 「打开应用没有更新提示，去设置里手动点检查才弹」——
   * 手动那次能成，纯粹因为那时网络已经好了。三次覆盖前 30 秒，够用了。
   *
   * 查成功（不论有没有新版）都会写 `update.lastAt`，后面的重试会被 3 分钟的
   * 间隔挡掉，所以不会出现「连查三次」。
   */
  useEffect(() => {
    if (!bridge.isNative) return
    let stop = false
    const timers = [4000, 13_000, 35_000].map(ms => window.setTimeout(() => {
      /* 已经弹过（尤其是强制更新）就别再出网了，后面的重试是给「前一次没查成」留的 */
      if (stop) return
      void autoCheckUpdate().then(i => {
        if (stop || !i) return
        stop = true
        setUpd(i)
      })
    }, ms))
    /* 匿名心跳（24h 一次，端点未配置时是 no-op）：跟着更新检查一起出门，
       别单独起一条网络路径 */
    window.setTimeout(() => { if (!stop) void statPing() }, 6000)
    return () => { stop = true; timers.forEach(t => window.clearTimeout(t)) }
  }, [])

  /* ---------- 全局快捷键 / 耳机线控 ----------
   * 媒体键、组合键都由 Rust 侧注册（窗口在后台也响应），这里只负责把动作接到播放器上。
   * 用 pRef 取最新播放器上下文，避免快捷键跟着每次快照重建。
   */

  /**
   * 锁屏收藏要动的**那首**。
   *
   * 以原生此刻在放的下标为准——锁屏卡上摆的就是它；界面上的 `current` 在后台
   * 早就是旧账（原生接歌 / 锁屏点下一曲之后界面没跟上），照它收藏会收藏错歌。
   * 原生问不到（安卓桥不在、浏览器预览）就退回界面那首。
   */
  const favTarget = useCallback(async (): Promise<LocalTrack | null> => {
    const p = pRef.current
    try {
      const live = await bridge.playerState()
      const i = typeof live.index === 'number' ? live.index : -1
      const q = p.queueState.queue
      /* 原生报的下标必须在当前队列范围内，否则是旧队列的账 */
      if (i >= 0 && i < q.length) return q[i]
    } catch {
      /* 原生问不到：退回界面那首 */
    }
    return p.current
  }, [])

  useGlobalHotkeys({
    playpause: () => pRef.current.togglePlay(),
    play: () => pRef.current.play(),
    next: () => pRef.current.next(),
    prev: () => pRef.current.prev(),
    fav: () => {
      /*
       * 锁屏那颗 ♥：要收藏的是**卡上那首**，不是界面此刻那首。
       *
       * 后台时前端的 JS 被系统冻住，界面那首早就是旧账了：原生自己接歌、或者
       * 用户在锁屏上点「下一首」之后，原生已经换到别的歌，界面还停在老位置。
       * 照界面那首收藏 = 收藏错歌（用户 2026-12-05 实报：锁屏点收藏，收藏没进去，
       * 卡片还跳去了另一首）。
       *
       * 原生手里有「此刻在放第几首」（`player_state` 的 index），那才是锁屏卡上
       * 摆着的那首——问一次原生，按它给的下标去队列里取。
       */
      void (async () => {
        const t = await favTarget()
        if (!t) return
        const on = await toggleFav(favRecOf(t))
        /* 留痕：锁屏那颗 ♥ 按下去之后到底收藏了哪首，日志里一眼能看出来 */
        void bridge.trace(`fav "${t.title ?? ''}" -> ${on ? '收藏' : '取消收藏'}`)
        toast(on ? '已收藏' : '已取消收藏', { ok: on })
      })()
    },
    setVolume: v => pRef.current.setVolume(v),
    getVolume: () => pRef.current.snapshot.volume,
    nudgeVolume: d => pRef.current.nudgeVolume(d),
    toggleMute: () => pRef.current.toggleMute(),
    seek: d => {
      const pl = pRef.current
      const dur = pl.snapshot.duration || pl.current?.duration || 0
      if (dur > 0) pl.seek(Math.min(dur, Math.max(0, pl.getPosition() + d)))
    },
    seekable: () => {
      const pl = pRef.current
      return (pl.snapshot.duration || pl.current?.duration || 0) > 0
    },
    toggleLyrics,
    openSearch: () => {
      setNowOpen(false)
      setLocalPl(null)
      nav('search')
      void bridge.invoke('show_main').catch(() => { /* 浏览器预览 */ })
    },
    toggleWindow: () => void toggleMainWindow(),
    musicLock: () => {
      if (lockRef.current) void musicDesk.exitLock()
      else void musicDesk.enterLock()
    },
  })

  /* ---------- 快捷键 ---------- */

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || document.querySelector('.modal-scrim:not([data-closing])')) return
      const tag = (e.target as HTMLElement)?.tagName?.toLowerCase()
      const inInput = tag === 'input' || tag === 'textarea'
      if (inInput) {
        if (e.key === 'Escape') (e.target as HTMLElement).blur()
        return
      }
      const pl = pRef.current
      if (e.key === ' ' && tag !== 'button') { e.preventDefault(); pl.togglePlay() }
      if (e.key === 'ArrowRight' && !e.altKey) pl.seek(Math.min(pl.snapshot.duration, pl.getPosition() + 5))
      if (e.key === 'ArrowLeft' && !e.altKey) pl.seek(Math.max(0, pl.getPosition() - 5))
      if (e.key === '/') {
        e.preventDefault()
        setNowOpen(false)
        setQueueOpen(false)
        setDetail(null)
        setLocalPl(null)
        setHomeFav(false)
        setHomeHist(false)
        setOnlinePl(v => (v && v.from === 'home' ? null : v))
        nav('home')
        // 搜索框在曲库页里：先把曲库作为「我的」的子页打开，再聚焦
        setHomeLib('all')
        window.setTimeout(() => document.querySelector<HTMLInputElement>('.page-slot[data-active] .library-page .search-box input')?.select(), 160)
      }
      if (e.key === 'q' || e.key === 'Q') setQueueOpen(o => !o)
      // F11 全屏：任何页面都能用（播放页右上角那颗按钮走同一个状态）
      if (e.key === 'F11') { e.preventDefault(); void toggleFullscreen() }
      if (e.key === 'Escape') {
        if (detail) { setDetail(null); return }
        if (queueOpen) { setQueueOpen(false); return }
        if (nowOpen) { flashPlayer(false); setNowOpen(false); return }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [detail, queueOpen, nowOpen])

  /*
   * 「先让画面动起来，再补细节」。
   *
   * 播放页是常挂载的（关闭时只是 opacity: 0），点 mini 播放栏时 React 要重渲染
   * 整棵子树——真机采样：JS ~350ms、样式重算 ~450ms。这 300~400ms 里画面一动不动，
   * 用户的感觉就是「点了卡一下才出来」。
   *
   * 这里在**点击的同一个事件里**直接改 DOM 属性：浏览器下一帧就能按现有内容把页面
   * 淡进来，不必等 React。随后 React 以同样的值渲染，不会打架。
   */
  const flashPlayer = (on: boolean) => {
    /* iOS 上「先动画面再补 React」同样适用（WKWebView 首帧一样慢），
       旧的条件是 isAndroid，iPhone 点播放条要等整树重渲染才见反应 */
    if (!(isAndroid || isIOS)) return
    try {
      const el = document.querySelector('.imm') as HTMLElement | null
      if (el) el.setAttribute('data-open', on ? 'true' : 'false')
      document.documentElement.dataset.imm = on ? '1' : ''
    } catch { /* 拿不到就退回 React 那条路 */ }
  }

  const openDetail = (t: LocalTrack | null) => {
    if (t) setQueueOpen(false) // 与队列抽屉互斥，避免双抽屉叠加
    setDetail(t)
  }

  /*
   * 画中画（桌面歌词）上的「回到 App」：**先把播放页打开**。
   *
   * iOS 原生收到那颗方框箭头后会把画中画窗口放大回应用。以前我们什么都不做，
   * 放大的落点是「离开时停着的那一页」（曲库/列表），用户看到的就是
   * 「黑一下、然后跳到别处」。现在原生先发这条 `pip://restore`，
   * 等这里的回执（`pip_restore_ready`）再放大，落点就是画好的播放界面。
   */
  useEffect(() => bridge.onPipRestore(() => {
    /*
     * 「放大的落点就是播放页」要拆成两半才成立（2026-11-28 第二次反馈）：
     *
     *   1. 页面本身**瞬间出现**。`flashPlayer` 只是先把 `data-open` 翻过来，
     *      `.imm` 那条 280ms 的位移淡入还在——系统放大动画落在一张正在淡入、
     *      还在往上滑的页面上，看起来就是「黑一下，然后滑到顶上」。
     *      这里给 <html> 挂 `data-imm-instant`，CSS 把播放页的过渡全关掉，
     *      等这一趟结束（600ms）再摘掉。
     *   2. 画完再让系统动。原生把 completionHandler 存着等回执，
     *      两帧之后（React 的重渲染 + 首帧合成）我们再回一条 `pip_restore_ready`。
     */
    const root = document.documentElement
    root.dataset.immInstant = '1'
    flashPlayer(true)
    openDetail(null)
    setQueueOpen(false)
    setNowOpen(true)
    requestAnimationFrame(() => requestAnimationFrame(() => {
      void bridge.invoke('pip_restore_ready').catch(() => {})
      window.setTimeout(() => { delete root.dataset.immInstant }, 600)
    }))
  }), [])

  /* ---------- 点击空白处收起右侧卡片 ----------
   * 播放列表、歌曲详情这类贴边弹出的卡片，点别处应该自动收回——
   * 总是要求用户先找到那颗小小的 ✕ 太费劲。开关按钮本身（data-panel-toggle）
   * 要排除，否则「点开关想关掉」会被 pointerdown 先收起、click 再打开，永远关不上。 */
  useEffect(() => {
    if (!queueOpen && !detail) return
    const onDown = (e: PointerEvent) => {
      const el = e.target as HTMLElement | null
      if (!el) return
      if (el.closest('.queue-drawer, .detail-panel, .modal-scrim, [data-panel-toggle]')) return
      if (queueOpen) setQueueOpen(false)
      if (detail) setDetail(null)
    }
    window.addEventListener('pointerdown', onDown, true)
    return () => window.removeEventListener('pointerdown', onDown, true)
  }, [queueOpen, detail])

  /*
   * 安卓返回键：先关「最上面那一层」，都不在才允许系统把应用退到后台。
   * 顺序就是这个界面的层叠顺序——播放页 > 抽屉 > 详情 > 子页 > 回首页。
   * 桌面上没有返回键，这段只在安卓壳里注册。
   */
  const backRef = useRef<() => boolean>(() => false)
  backRef.current = () => {
    const modal = document.querySelector('.modal-scrim:not([data-closing])')
    if (modal) {
      modal.querySelector<HTMLButtonElement>('.modal-x')?.click()
      return true
    }
    if (detail) { setDetail(null); return true }
    if (queueOpen) { setQueueOpen(false); return true }
    if (nowOpen) { flashPlayer(false); setNowOpen(false); return true }
    if (plImport) { setPlImport(false); return true }
    if (onlinePl) { setOnlinePl(null); return true }
    if (localPl) { setLocalPl(null); return true }
    if (homeFav) { setHomeFav(false); return true }
    if (homeHist) { setHomeHist(false); return true }
    if (homeLib) { setHomeLib(false); return true }
    if (page !== 'home') { nav('home'); return true }
    return false
  }
  useEffect(() => {
    /* iOS 没有系统返回键，手势侧滑默认是「导航返回」，WKWebView 里没有
       history 可退时它什么都不做——弹层（播放页/抽屉）关不掉。
       handler 注册上之后，安卓由原生返回键调它（`__syBack`），
       iOS 由下面 useEdgeBack 的左缘右滑调它。 */
    if (!(isAndroid || isIOS)) return
    setBackHandler(() => backRef.current())
    return () => setBackHandler(null)
  }, [])

  /*
   * iOS：左边缘往右滑 = 返回上一层。
   *
   * 安卓不用（系统自带边缘返回），所以只在 iOS 打开——两边同时装会互相抢手势。
   * 层叠顺序直接复用上面的 backRef，和安卓返回键是同一份真值。
   */
  const canBackRef = useRef<() => boolean>(() => false)
  canBackRef.current = () => !!(
    document.querySelector('.modal-scrim:not([data-closing])') ||
    detail || queueOpen || nowOpen || plImport || onlinePl || localPl ||
    homeFav || homeHist || homeLib || page !== 'home'
  )
  useEdgeBack({
    enabled: isIOS,
    canBack: () => canBackRef.current(),
    onBack: () => backRef.current(),
  })

  /*
   * 「其他应用打开」送进来的文件（安卓 / iOS）。
   *
   * 两条路：原生先把文件摆到 `caches/inbox` 写一行 pending.json，这里启动时取一次
   * （`take_open_file`，取走即删）；应用已经开着时安卓还会额外推 `app://open-file`。
   * 按 id 去重，只处理一次。
   *
   * 收进来的东西按扩展名分两路：
   * - **歌单**（.lxmc / .json / .m3u…）→ 直接导，用户点了「用疏音打开」就是想导它；
   *   中转给「我的」页去做（那边才有歌单 store），顺手切过去让他看见结果。
   * - **音源脚本**（.js）→ 必须问一句，别人的文件不该悄悄改配置。
   */
  useEffect(() => {
    /* 「用疏音打开」这条系统入口：安卓一直有；iOS / macOS 由 tao 的
       RunEvent::Opened + 冷启动观察者（见 ios_openurl.rs）共同兜住 */
    if (!isAndroid && !bridge.isMac && !isIOS) return
    let alive = true
    const seen = new Set<string>()

    const ask = async (f: IncomingFile | null) => {
      if (!alive || !f) return
      if (f.id) {
        if (seen.has(f.id)) return
        seen.add(f.id)
      }
      /*
       * 原生那边没读成文件时会带 error 回来（stage_open_failed 写的 pending.json）。
       * 以前这种情形是静默 return —— 用户点了「用疏音打开」屏幕上什么都不会发生，
       * 只能靠猜。现在把原因直接说给他。
       */
      if (f.error) {
        toast(`打不开「${f.name || '这个文件'}」：${f.error}`, { bad: true })
        return
      }
      if (!f.path) return
      if (isPlaylistFile(f.name)) {
        pushIncomingPlaylist({ path: f.path, name: f.name })
        /*
         * 落到「导入歌单」子页：那里会把文件解析出来、跟曲库对一遍，
         * 让用户看着匹配结果决定要不要存。静默建歌单太武断——
         * 送错文件（一封 txt）时他连发生了什么都不知道。
         */
        nav('home')
        setPlImport(true)
        return
      }
      const name = f.name.replace(/\.[^.]+$/, '') || '未命名音源'
      const ok = await confirm(f.source
        ? {
            title: '导入音源脚本？',
            message: `「${name}」\n导入后会给在线搜索 / 歌单提供直链，随时能在设置里删掉。`,
            confirmText: '导入',
            cancelText: '不导入',
          }
        : {
            title: '这个文件不像音源脚本',
            message: `「${f.name}」里没找到洛雪脚本的 @name / module.exports 痕迹。\n仍可以试着导入，失败了不会影响已有的音源。`,
            confirmText: '仍然导入',
            cancelText: '取消',
          })
      if (!alive || !ok) return
      try {
        const real = await bridge.importSourceStaged(f.path, f.name)
        const dir = await bridge.sourcesDefaultDir()
        if (dir) await sourceManager.loadAll([dir])
        toast(`已导入音源「${real}」`, { ok: true })
      } catch (e) {
        toast(e instanceof Error ? e.message : '导入失败', { bad: true })
      }
    }

    const take = () => { void bridge.takeOpenFile().then(ask) }
    const off = bridge.isMac
      ? bridge.onMacOpenFile(take)
      : onNative('app://open-file', payload => { void ask(payload as IncomingFile) })
    take()

    /*
     * iOS 没有事件推送：文件是在 App 已经在后台时送进来的话，
     * 只会在下一次回到前台才被读走。每次可见就取一次，代价是一次读文件。
     */
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      take()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      off()
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [nav])

  /*
   * 分享链接唤起（`shuyin://song?…`）。
   *
   * 别人点我们分享出去的链接 → 官网落地页跳这个 scheme → 系统拉起本应用。
   * 冷启动时 URL 比 WebView 早到，原生落盘（`take_deeplink`），这里启动取一次；
   * 已经在后台时也靠「回到前台再取一次」兜住。
   *
   * 只认 song 这一种：别的路径（以后可能做的歌单分享）先忽略，别把参数当歌名搜。
   */
  useEffect(() => {
    let alive = true
    /*
     * 同一条链接短时间去重：冷启动 / 事件推送 / 回到前台可能几乎同时到达，
     * 但用户过一会儿再点同一条链接应该还能再播一次，所以只压 1.5 秒内的重复，
     * 不用「整个会话只认一次」的 Set。
     */
    const seen = new Map<string, number>()
    const handle = async (raw: string | null) => {
      if (!alive || !raw) return
      const now = Date.now()
      const last = seen.get(raw)
      if (last != null && now - last < 1500) return
      seen.set(raw, now)
      const link = parseDeeplink(raw)
      if (!link) return
      void bridge.trace('deeplink handle')
      try {
        const song = await resolveDeeplink(link)
        if (!alive) return
        if (!song) {
          toast('没找到这首歌，可以手动搜一下', { bad: true })
          nav('search')
          return
        }
        void bridge.trace('deeplink play')
        /*
         * 冷启动时播放器还在恢复上次的队列 / 曲目（`PlayerProvider` 的 hydrate）。
         * 不等它跑完就 `playOne`，恢复那一轮后脚会把队列换回旧歌、把刚点的这首冲掉
         * ——用户看到的还是「链接打开了，放的仍是原来那首」。等它就绪再点歌，
         * 顺序永远是「恢复完 → 把分享的这首插到下一首并播放」。
         * 已经开着（热启动）时 `ready` 早就是 true，这里一次都不等。
         */
        for (let i = 0; i < 60 && alive && !pRef.current.ready; i++) {
          await new Promise(r => window.setTimeout(r, 50))
        }
        if (!alive) return
        /* 用 ref 取最新的播放器：下面 effect 的依赖里**不能放 `p`**（见下） */
        pRef.current.playOne(toLocalTrack(song))
      } catch (e) {
        if (alive) toast(e instanceof Error ? e.message : '打不开这个链接', { bad: true })
      }
    }
    void bridge.takeDeeplink().then(handle)
    /* 应用已开着时原生会推事件（Windows 单实例回调 / 后台收到） */
    const off = bridge.onDeeplink(raw => { void bridge.takeDeeplink().then(u => handle(u ?? raw)) })
    const onVisible = () => {
      if (document.visibilityState === 'visible') void bridge.takeDeeplink().then(handle)
    }
    const onFocus = () => { void bridge.takeDeeplink().then(handle) }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onFocus)
    return () => {
      alive = false
      off()
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onFocus)
    }
    /*
     * **依赖只有 `nav`**（2026-12-27 用户反馈「点分享链接只打开应用，还在放原来那首」）。
     *
     * 以前这里是 `[nav, p]`：`p` 是播放器上下文，播放中快照每 250ms 换一次身份
     * → 这个 effect 每 250ms 卸载重建一次。后果两条：
     *   1. 上一轮的 `alive` 立刻变 false，`resolveDeeplink`（要联网搜一次，几百毫秒）
     *      还没回来就被丢弃 —— 链接取走了、歌却没播，界面还停在原来的歌上；
     *   2. `onDeeplink` 每次都要动态 import + listen 重新挂，中间有空窗，事件可能丢。
     * 播放器改走 `pRef`，effect 只在挂载时建一次。
     */
  }, [nav])

  // 设置还没读出来：先铺一张同色的静态底（绝不留白屏），最多 1.2s
  if (firstLaunch === null) {
    return (
      <div className="splash" aria-hidden="true">
        <div className="splash-inner" />
      </div>
    )
  }

  if (showSplash) {
    return <Splash firstLaunch={firstLaunch} reducedMotion={th.reducedMotion} onDone={() => setShowSplash(false)} />
  }

  return (
    <>
      {/* 手机 / 平板 / 车机没有窗口标题栏这回事（那是桌面端的自定义窗口边框） */}
      {shell === 'desk' && <TitleBar page={page} />}
      <Sidebar
        page={page} trackCount={p.library.length}
        /* 车机的导轨是「播放页开着时的唯一出路」：沉浸页是全屏浮层，
           导轨点 媒体库/搜索/设置 却只换底下的页面、不关浮层——用户就被
           永远压在播放页下面（车机版「直接用不了」的第二成因）。
           导航 = 离开播放页，一起把浮层收掉。 */
        onNavigate={p => { if (shell === 'car') { flashPlayer(false); setNowOpen(false) } nav(p) }}
        nowOpen={nowOpen}
        onOpenNow={() => { flashPlayer(true); openDetail(null); setQueueOpen(false); setNowOpen(true) }}
        /* 车机导轨第二格：进完整的「我的」页（本地音乐/播放历史/为你推荐/今天听什么）。
           以前强制 homeLib='all' 直跳本地曲库——每日推荐、猜你喜欢整块看不到，
           用户以为功能被砍了（2026-11-21）。 */
        onOpenLibrary={() => { flashPlayer(false); setNowOpen(false); nav('home') }}
      />
      {/* 平板（设计稿 08）：右侧 340 的「正在播放」栏，底部的播放条让位给它 */}
      {shell === 'tablet' && (
        <TabletDock
          onOpenNow={() => { flashPlayer(true); openDetail(null); setQueueOpen(false); setNowOpen(true) }}
          onOpenQueue={() => setQueueOpen(true)}
        />
      )}
      {/*
       * 页面是一条**横向长条**（`.page-track`），每个页面占满一屏宽（`.page-slot`）。
       *
       * 为什么不是「一个 page-host 里面换内容」：横滑要跟手，就得让**下一屏**
       * 跟着手指一起进来。以前拖的时候屏幕上只有当前页，抬手后才把旧页滑出去、
       * 再把新页从对面推进来——两段动作接在一起，用户看到的是「旧页走完、空了
       * 一下、新页才来」（用户原话：「下一个进来的没有跟上，有割裂感」）。
       * 摆成一条长条之后，位移就是这条长条的 left 偏移，两边同屏移动。
       *
       * 触屏提前挂载相邻页，避免横滑时露出空白。已经看过的页面切走后保留。
       */}
      <main className="page-host" ref={pageHost}>
        <div
          className="page-track"
          ref={pageTrack}
          style={{ marginLeft: `-${Math.max(0, pageIdx) * 100}%` }}
        >
        {/*
         * 「我的」常驻挂载（和搜索页同一套思路）：从收藏的歌单点进在线歌单详情、
         * 再返回时，歌单网格的滚动位置和本地曲库的搜索词都还在。
         */}
        <PageSlot {...slotProps('home')}>
          <div className="page-keep" hidden={!!homeDetail || !!localPl || !!homeLib || homeFav || homeHist}>
            <HomePage
              onOpenDetail={openDetail}
              onOpenLocalPlaylist={id => setLocalPl(id)}
              onOpenOnlinePlaylist={r => { setLocalPl(null); setOnlinePl({ ...r, from: 'home' }) }}
              onOpenLibrary={() => { setLocalPl(null); setHomeLib('all') }}
              onOpenFavs={() => { setLocalPl(null); setHomeLib(false); setHomeFav(true) }}
              onOpenHistory={() => { setLocalPl(null); setHomeLib(false); setHomeFav(false); setHomeHist(true) }}
            />
          </div>
          {!homeDetail && localPl && (
            <div className="page-keep push">
              <LocalPlaylistPage id={localPl} onBack={() => setLocalPl(null)} onOpenDetail={openDetail} />
            </div>
          )}
          {!homeDetail && homeFav && (
            <div className="page-keep push">
              <FavPage onBack={() => setHomeFav(false)} />
            </div>
          )}
          {!homeDetail && homeHist && (
            <div className="page-keep push">
              <HistoryPage onBack={() => setHomeHist(false)} />
            </div>
          )}
          {!homeDetail && homeLib && (
            <div className="page-keep push">
              <LibraryPage
                onOpenDetail={openDetail}
                initialChip={homeLib === 'fav' ? 'fav' : 'all'}
                onBack={() => setHomeLib(false)}
              />
            </div>
          )}
          {/*
           * 「我的」里点开的在线歌单：**不切页面**，压在「我的」上面，
           * 侧栏还停在「我的」，返回键写「返回我的」。
           */}
          {homeDetail && (
            <div className="page-keep push">
              <PlaylistDetailPage
                source={homeDetail.source}
                id={homeDetail.id}
                name={homeDetail.name}
                backLabel="返回我的"
                onBack={() => setOnlinePl(null)}
              />
            </div>
          )}
        </PageSlot>
        {/*
         * 在线搜索**常驻挂载**，只在不可见时隐藏。
         *
         * 以前 `page === 'search' && <SearchPage/>`：切到下载页再切回来，组件被卸载，
         * 搜索结果、关键词、当前 Tab 全没了——用户搜到一半去看一眼下载进度，
         * 回来得重新搜一次。搜索是这一页最贵的操作（四个平台并发 + 风控），
         * 不该因为切个页面就白做。
         *
         * 歌单详情也是同一套：从详情返回搜索结果时，搜索页的 DOM 和状态都还在。
         */}
        <PageSlot {...slotProps('search')}>
          <div className="page-keep" hidden={!!searchDetail}>
            <SearchPage onOpenPlaylist={r => setOnlinePl({ ...r, from: 'search' })} />
          </div>
          <div className="page-keep push" hidden={!searchDetail}>
            {searchDetail && (
              <PlaylistDetailPage
                source={searchDetail.source}
                id={searchDetail.id}
                name={searchDetail.name}
                onBack={() => setOnlinePl(null)}
              />
            )}
          </div>
        </PageSlot>
        {/*
         * 歌单广场**常驻挂载**：切去下载页再回来，翻到第 5 页的列表和滚动位置还在，
         * 不会把人打回第一屏（和在线搜索同一个理由，那一页最贵的是「翻」）。
         * 「导入歌单」是它下面的子页，从广场的按钮进，返回也回广场。
         */}
        <PageSlot {...slotProps('playlist')}>
          <div className="page-keep" hidden={plImport || !!squareDetail}>
            <PlaylistSquarePage
              active={page === 'playlist'}
              onOpenPlaylist={r => setOnlinePl({ ...r, from: 'square' })}
              onImport={() => setPlImport(true)}
            />
          </div>
          {plImport && (
            <div className="page-keep push">
              <PlaylistImportPage onBack={() => setPlImport(false)} />
            </div>
          )}
          {squareDetail && (
            <div className="page-keep push">
              <PlaylistDetailPage
                source={squareDetail.source}
                id={squareDetail.id}
                name={squareDetail.name}
                fallbackCover={squareDetail.cover}
                backLabel="返回广场"
                onBack={() => setOnlinePl(null)}
              />
            </div>
          )}
        </PageSlot>
        <PageSlot {...slotProps('downloads')}>
          <DownloadsPage />
        </PageSlot>
        <PageSlot {...slotProps('settings')}>
          <SettingsPage deskOn={deskOn} onToggleDesk={toggleDesk}
            islandOn={islandOn} onToggleIsland={() => void changeIsland(!islandOn)} />
        </PageSlot>
        </div>
      </main>
      {/* `idle` = 没在响就不要这条贴边光带（暂停后只剩一条极淡的虚线，像故障）。
          开关关掉时连边都不该有东西，交给 CSS 把整层收成 0。 */}
      <SpectrumEdges
        playing={p.snapshot.playing}
        variant={specStyle}
        imm={nowOpen}
        idle={!p.snapshot.playing || !specOn}
      />
      <PlayBar
        onOpenQueue={() => { openDetail(null); setQueueOpen(o => !o) }}
        queueOpen={queueOpen}
        onOpenNow={() => { flashPlayer(true); openDetail(null); setQueueOpen(false); setNowOpen(true) }}
        onOpenDetail={() => { if (p.current) openDetail(p.current) }}
        onOpenLyrics={toggleLyrics}
        lyricsOn={lyricsOn}
      />
      {/* 播放列表是抽屉（z-index 70 > 播放页 60），直接压在播放页上就行。
          以前先 setNowOpen(false) 再开抽屉，等于「点播放列表 → 播放页被关掉 →
          露出底下的本地音乐页 → 抽屉才弹出来」，看着就像退回了曲库。 */}
      <ImmersivePlayer
        open={nowOpen}
        onClose={() => { flashPlayer(false); setNowOpen(false) }}
        onOpenDetail={() => { if (p.current) openDetail(p.current) }}
        onOpenQueue={() => setQueueOpen(true)}
        onToggleLyrics={toggleLyrics}
        onOpenDownloads={() => { flashPlayer(false); setNowOpen(false); nav('downloads') }}
        lyricsOn={lyricsOn}
        onToggleDesk={toggleDesk}
        deskOn={deskOn}
      />
      <QueueDrawer open={queueOpen} onClose={() => setQueueOpen(false)} overPlayer={nowOpen} />
      {/* 全局轻提示：登录报错、导入结果、加入歌单……都走这里，顶部居中不占布局 */}
      <ToastHost low={nowOpen} />
      {/* 全局分享面板：列表 / 队列右键「分享」都弹它，挂在根部避免菜单卸载时面板跟着消失 */}
      <ShareSheetHost />
      {/* 全局确认框：替换掉系统原生 confirm（白底英文按钮，和应用风格完全不搭） */}
      <ConfirmHost />
      {/* 发现新版本：启动时查一次，弹应用内弹窗（不是系统白框） */}
      <UpdateDialog
        info={upd}
        onSkip={() => {
          if (!upd) return
          /* 强制更新：任何「关闭」都不生效（× / 遮罩 / Esc 已在 Modal 里挡掉） */
          if (upd.force) return
          void skipVersion(upd.latest)
          setUpd(null)
        }}
        /*
         * 强制更新：打开下载页**不关弹窗**。
         * 以前点「立即更新」就把弹窗收掉，用户从浏览器回来照样能用旧版本，
         * 强制更新等于没做（2026-12-06 实报）。
         */
        onGo={async () => {
          if (upd) await openDownload(upd.url)
          if (!upd?.force) setUpd(null)
        }}
      />
      <TrackDetail
        track={detail}
        onClose={() => setDetail(null)}
        onPlay={t => p.playList(p.library.length ? p.library : [t], Math.max(0, p.library.findIndex(x => x.id === t.id)))}
        onQueueNext={t => p.addToQueue(t, 'next')}
      />
      {p.lastError && (
        <div className={'app-toast' + (nowOpen ? ' low' : '')} role="alert">
          <span className="app-toast-icon" aria-hidden="true">!</span>
          <span className="app-toast-text">{p.lastError}</span>
          {/* 在线曲目取链失败时，「重试 / 换源」要随手可点——让用户再去播放条找按钮太绕。
              两者不同：重试是**同一批音源**再取一次（网络刚恢复、接口偶发超时），
              换源是把上次那家拉黑（真挂了 / 给的是试听）。断网重连后该先点重试。 */}
          {p.online && (
            <>
              <button className="app-toast-act" onClick={() => p.retryCurrent()}>重试</button>
              <button className="app-toast-act" onClick={() => { p.clearError(); p.switchSource() }}>换源</button>
            </>
          )}
          {/*
            * 最后那颗是**真停止**，不是「把字收起来」。
            *
            * 以前这里是「关闭」，点了只清文案：失败分支排的「3 秒后自动切下一首」
            * 和「6 秒后重试×2」都还在，于是歌自己一首首往下跳、每首都转圈失败，
            * 用户按完关闭发现根本没停（2026-11-22 iOS 反馈：播不了也停不下来）。
            * 现在交给 stopPlayback：清定时器 + 作废在途结果 + 原生 stop。
            */}
          <button
            onClick={p.stopPlayback}
            title="停止加载，并撤掉自动重试 / 自动下一首"
          >停止</button>
        </div>
      )}
      {/* 非阻断提示：自动降档 / 自动换平台。有错误条时让位，别两条叠一起 */}
      {!p.lastError && p.onlineNotice && (
        <div className={'app-toast soft' + (nowOpen ? ' low' : '')} role="status">
          <span className="app-toast-icon" aria-hidden="true">✓</span>
          <span className="app-toast-text">{p.onlineNotice}</span>
          <button onClick={p.clearNotice} aria-label="关闭提示">关闭</button>
        </div>
      )}
    </>
  )
}
