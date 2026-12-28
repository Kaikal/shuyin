/**
 * 在线搜索页：单曲 / 歌单 两个 Tab，四个平台可任选。
 *
 * 四个必须做对的地方（都是踩过的坑）：
 *   1. **300ms 防抖** —— 每敲一个字就发 4 个平台的请求，会被风控，也会把 UI 打满
 *   2. **requestId 竞态保护** —— 后发的请求可能先回来，回填前必须校验序号，
 *      否则「搜周杰」的结果会盖掉「搜周杰伦」的结果
 *   3. **来源标签不可省** —— 四个平台的歌重名极多，不标平台用户根本分不清点了哪个
 *   4. **输入中走联想、不抢跑全量搜索** —— 打字时输入框下面是联想列表（见
 *      `lib/searchSuggest.ts`），这时候再自动搜一遍等于每次停手打八个请求，
 *      而且结果会把联想面板顶掉。回车 / 点联想 / 点搜索才真正开搜；
 *      输入框失焦（点别处去了）仍然按老规矩自动搜，不至于「打了字没反应」。
 *
 * 动效克制：不做逐项 stagger 入场（列表几十行，入场动画会让滚动发飘）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { fmtTime } from '@shuyin/core'
import { PlatformBusyError } from '@shuyin/lx-provider'
import type {
  PlaylistSearchItem, PlatformSource, SearchSong,
} from '@shuyin/lx-provider'
import { ALL_PLATFORMS } from '@shuyin/lx-provider'
import { usePlayer } from '../lib/PlayerProvider'
import { apiFor, onlineId, platformName, toLocalTrack } from '../lib/online'
import { alternateCover } from '../lib/coverUrl'
import { normalizeCoverUrl } from '../lib/coverHost'
import { useHotWords } from '../lib/hotSearch'
import { useSearchSuggest } from '../lib/searchSuggest'
import { KEYS, settings } from '../lib/settings'
import { toast } from '../lib/toast'
import { confirm } from '../lib/confirm'
import { queueToast } from '../lib/queueToast'
import { consumeLongPress, longPressProps } from '../lib/longPress'
import { usePlaylists } from '../lib/localPlaylists'
import { favRecOf, useFavs } from '../lib/favTracks'
import { rememberCover } from '../lib/mediaCache'
import { resyncScroll } from '../lib/scrollFix'
import { bridge } from '../lib/bridge'
import { IconHeart, IconHeartFilled, IconMore, IconMusicNote, IconNext, IconSearch, IconStar, IconUser } from '../components/icons'
import { OnlineSongMenu } from '../components/OnlineSongMenu'

type Tab = 'song' | 'playlist'

interface Props {
  onOpenPlaylist(p: { source: PlatformSource; id: string; name: string }): void
}

interface Row {
  song: SearchSong
  /** 该行所属平台（= song.source，展开写是为了渲染时少一次属性访问） */
  platform: PlatformSource
}

/**
 * 把命中的那几个字加粗。
 *
 * 联想列表里一眼要看出「我打的字在哪儿」——尤其是歌手名当联想词时，
 * 不打亮的话「周杰伦」和「周杰」看起来没什么区别。
 */
function mark(text: string, q: string) {
  if (!q) return text
  const i = text.toLowerCase().indexOf(q.toLowerCase())
  if (i < 0) return text
  return (
    <>
      {text.slice(0, i)}
      <b>{text.slice(i, i + q.length)}</b>
      {text.slice(i + q.length)}
    </>
  )
}

export function SearchPage({ onOpenPlaylist }: Props) {
  const bookmarks = usePlaylists()
  /** 收藏的歌曲（行尾那颗心 / 菜单里的「添加到喜欢」共用同一份状态） */
  const favs = useFavs()
  /** 收藏/取消收藏的轻提示 */
  const p = usePlayer()
  const [tab, setTab] = useState<Tab>('song')
  /** 右键菜单：在线曲目以前没有菜单，右键等于没反应 */
  const [menu, setMenu] = useState<{ x: number; y: number; song: SearchSong } | null>(null)
  const [input, setInput] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const [keyword, setKeyword] = useState('')
  /*
   * 联想面板的三个状态：有没有焦点、有没有被 Esc/回车关掉、键盘高亮第几条。
   * 面板开着的判定是「有焦点 + 没手动关 + 有字」——都满足了再去要联想，
   * 面板关着就别为一个看不见的列表打请求。
   */
  const [focused, setFocused] = useState(false)
  const [sugDismissed, setSugDismissed] = useState(false)
  const [hi, setHi] = useState(-1)
  const [platforms, setPlatforms] = useState<PlatformSource[]>(ALL_PLATFORMS)
  const [history, setHistory] = useState<string[]>([])
  const [editingHistory, setEditingHistory] = useState(false)
  const historyRef = useRef<string[]>([])
  /** 空态里的「各平台热搜」（按当前勾选的平台，按天缓存） */
  const hot = useHotWords(platforms)
  const sugOpen = focused && !sugDismissed && input.trim().length > 0
  const sug = useSearchSuggest(input, platforms, sugOpen, history)
  const sugList = sugOpen ? sug.items : []
  const [songs, setSongs] = useState<Row[]>([])
  const [playlists, setPlaylists] = useState<PlaylistSearchItem[]>([])
  const [loading, setLoading] = useState(false)
  /*
   * 「这一次搜索」的编号。
   *
   * 搜索 effect 的依赖是 keyword / 平台 / tab——**同一个词再点一次「搜索」
   * 依赖一个都没变，effect 不会重跑**。以前离网搜过一次失败，联网后再搜同一个词
   * 屏幕上就一直是上次那排错误/空白，用户只能换一个字或者退出重进
   * （用户 2026-11 的原话：「第一次没联网，后续就一直是加载失败」）。
   * 每次显式提交都 +1，依赖里带上它，点一次就真发一轮。
   */
  const [nonce, setNonce] = useState(0)
  const [errors, setErrors] = useState<Array<{ platform: PlatformSource; message: string }>>([])
  /** 平台限流造成的「暂时跳过」：不是失败，单独用一行灰字提示，不糊红条 */
  const [busy, setBusy] = useState<PlatformSource[]>([])
  /** 每轮搜索一个序号，只有最新一轮的结果能写进 UI */
  const reqId = useRef(0)
  /**
   * 当前这块内容区的滚动容器（单曲列表 / 歌单栅格 / 热搜空态，三选一渲染）。
   *
   * 结果整批换掉之后要调一次 `resyncScroll`：iOS / macOS 的 WebKit 会缓存
   * 滚动容器的「可滚动区域」，内容整体替换后缓存不更新，往某个方向就拉不动
   * （用户 2026-12-03 报的「搜索页又不能往上滑动」）。详见 `lib/scrollFix.ts`。
   */
  const scroller = useRef<HTMLDivElement | null>(null)
  const takeScroller = useCallback((node: HTMLDivElement | null) => { scroller.current = node }, [])

  /* 历史 + 平台偏好 */
  useEffect(() => {
    const initial = historyRef.current
    void settings.get<string[]>(KEYS.searchHistory).then(v => {
      if (v && historyRef.current === initial) {
        historyRef.current = v
        setHistory(v)
      }
    })
    void settings.get<PlatformSource[]>(KEYS.searchPlatforms).then(v => {
      if (v && v.length) setPlatforms(v)
    })
  }, [])

  const saveHistory = useCallback((next: string[]) => {
    historyRef.current = next
    setHistory(next)
    if (!next.length) setEditingHistory(false)
    void settings.set(KEYS.searchHistory, next)
  }, [])

  const pushHistory = useCallback((kw: string) => {
    saveHistory([kw, ...historyRef.current.filter(x => x !== kw)].slice(0, 12))
  }, [saveHistory])

  const clearHistory = async () => {
    if (await confirm({
      title: '清空最近搜索？',
      message: '将删除本机的全部搜索记录，播放历史会保留。',
      confirmText: '清空搜索记录',
      danger: true,
    })) saveHistory([])
  }

  const togglePlatform = useCallback((s: PlatformSource) => {
    setPlatforms(prev => {
      const has = prev.includes(s)
      // 至少留一个，全关掉就没有搜索目标了
      if (has && prev.length === 1) return prev
      const next = has ? prev.filter(x => x !== s) : [...prev, s]
      void settings.set(KEYS.searchPlatforms, next)
      return next
    })
  }, [])

  /*
   * 300ms 防抖：停止输入后才发请求。
   *
   * **输入框有焦点、有字时先不提交**——那段时间是联想面板的，同一句话再打
   * 一轮全量搜索既浪费请求，结果回来了还会把联想顶掉。失焦（去点平台筛选 /
   * 忽然不想搜了）就照老规矩自动搜，不会出现「打了字什么都没有」。
   * 清空输入仍然立即生效：空关键字本身就是「回到热搜空态」。
   */
  useEffect(() => {
    const kw = input.trim()
    if (!kw) { setKeyword(''); return }
    if (focused) return
    const t = window.setTimeout(() => setKeyword(kw), 300)
    return () => window.clearTimeout(t)
  }, [input, focused])

  /* 真正搜索：并发打各平台，失败的平台单独记录但不影响其它平台 */
  useEffect(() => {
    if (!keyword) {
      setSongs([])
      setPlaylists([])
      setErrors([])
      setBusy([])
      setLoading(false)
      return
    }
    const id = ++reqId.current
    setEditingHistory(false)
    setLoading(true)
    setErrors([])
    setBusy([])

    const targets = platforms
    const jobs = targets.map(async (s): Promise<{ s: PlatformSource; songs?: SearchSong[]; playlists?: PlaylistSearchItem[]; err?: string; busy?: boolean }> => {
      const api = apiFor(s)
      if (!api) return { s, err: '该平台暂不支持' }
      /*
       * 一次真实请求 + **失败重试一次**。
       *
       * 冷启动 / 刚从后台回来时，这一发请求常常赶上网络还没醒（Wi-Fi 刚从休眠
       * 重连、DNS 没就绪），一失败就四个平台全红，用户看到「搜什么都失败」。
       * 重试只花几百毫秒，能把这批「假失败」清掉；限流不算（那是平台明确拒绝）。
       */
      const once = async () => {
        if (tab === 'song') {
          if (!api.supportsSearch) throw new Error('该平台不支持搜索')
          const r = await api.search(keyword, 1, 30)
          return { s, songs: r.list }
        }
        if (!api.supportsPlaylistSearch || !api.searchPlaylist) throw new Error('该平台不支持歌单搜索')
        const r = await api.searchPlaylist(keyword, 1, 24)
        return { s, playlists: r.list }
      }
      try {
        return await once()
      } catch (e) {
        if (e instanceof PlatformBusyError) return { s, busy: true }
        await new Promise(r => window.setTimeout(r, 700))
        try {
          return await once()
        } catch (e2) {
          if (e2 instanceof PlatformBusyError) return { s, busy: true }
          return { s, err: e2 instanceof Error ? e2.message : String(e2) }
        }
      }
    })

    /*
     * 流式回填：四家谁先回来先显示谁（以前 Promise.all 等最慢那家——QQ 500 挂
     * 5 秒时整页搜索就必须等 5 秒以上）。`byPlatform` 按平台缓存结果，每次按
     * targets 顺序重算一份，最终顺序和 Promise.all 一样，只是过程不空等。
     */
    const byPlatform = new Map<PlatformSource, { s: PlatformSource; songs?: SearchSong[]; playlists?: PlaylistSearchItem[]; err?: string; busy?: boolean }>()
    const publish = () => {
      if (id !== reqId.current) return
      const rows: Row[] = []
      const lists: PlaylistSearchItem[] = []
      const errs: Array<{ platform: PlatformSource; message: string }> = []
      const buses: PlatformSource[] = []
      let pending = 0
      for (const s of targets) {
        const r = byPlatform.get(s)
        if (!r) { pending++; continue }
        if (r.busy) { buses.push(r.s); continue }
        if (r.err) { errs.push({ platform: r.s, message: r.err }); continue }
        if (r.songs) for (const sg of r.songs) rows.push({ song: sg, platform: r.s })
        if (r.playlists) lists.push(...r.playlists)
      }
      setSongs(rows)
      setPlaylists(lists)
      setErrors(errs)
      setBusy(buses)
      setLoading(pending > 0)
      if (pending === 0 && (rows.length || lists.length)) pushHistory(keyword)
    }
    for (const job of jobs) {
      void job.then(r => {
        if (id !== reqId.current) return
        byPlatform.set(r.s, r)
        publish()
      })
    }
    // 清空输入或离开页面后，旧请求不能再填回结果和历史。
    return () => { reqId.current++ }
  }, [keyword, platforms, tab, pushHistory, nonce])

  /*
   * 结果整批换掉之后，重同步一次滚动容器的「可滚动区域」。
   *
   * 必须在 loading 落下来之后跑：那才是内容高度最终确定的时刻。
   * 换 tab（单曲 ↔ 歌单）同样要跑，两个容器的 DOM 是换了一棵的。
   */
  useEffect(() => {
    if (loading) return
    resyncScroll(scroller.current)
  }, [songs, playlists, loading, keyword, tab])

  /*
   * 埋点：这一批结果里有多少首**根本没有封面 URL**。
   *
   * 和 `<img onError>` 那条配合使用，把「没封面」的两种成因分开：
   *   · 这里有输出 → 平台接口没给 albummid / cover 字段（解析问题）；
   *   · 这里没输出 + 有 `sr cover fail` → 地址对、图拿不下来（域名/网络）。
   * 用户 2026-12-03 报「QQ 音乐搜出来的列表都没有封面图片」，就靠这两条定性。
   */
  useEffect(() => {
    if (!songs.length) return
    const noImg = songs.filter(r => !r.song.img)
    if (!noImg.length) return
    void bridge.trace(
      `sr no-cover ${noImg.length}/${songs.length} eg=${noImg[0].platform}:"${noImg[0].song.name}"`,
    )
  }, [songs])

  const submit = useCallback((kw?: string) => {
    const v = (kw ?? input).trim()
    setInput(v)
    setKeyword(v)
    /* 同一个词重复提交时 keyword 不变、effect 不会重跑，靠 nonce 强制发一轮 */
    setNonce(n => n + 1)
    /* 搜了就把联想收起来：面板还挂着会挡住第一屏结果 */
    setSugDismissed(true)
    setHi(-1)
  }, [input])

  const clearSearch = () => {
    submit('')
    inputRef.current?.focus()
  }

  /*
   * 网络回来时，把当前这个词**自动重发一轮**。
   *
   * 用户不需要自己发现「哦网好了，我再点一次搜索」——离线那一轮留下的
   * 四行红字会自己换成结果。词没变时也靠 nonce 真正打出去。
   */
  useEffect(() => {
    if (!keyword) return
    const up = () => setNonce(n => n + 1)
    window.addEventListener('online', up)
    return () => window.removeEventListener('online', up)
  }, [keyword])

  /**
   * 点行内播放。
   *
   * **点在正在播的这一首上 = 暂停 / 继续**，不是「从头再放一遍」。
   * 以前无条件 `playOne`：用户想暂停，点一下却重新加载（在线曲目还要重新取链），
   * 结果「点了没反应」和「歌从头开始」两种体验都出现过。
   * 队列也不会重复：`playOne` 本来就按 id 找位置，暂停这条路根本不碰队列。
   */
  const playSong = useCallback((row: Row) => {
    const id = onlineId(row.song)
    if (p.current?.id === id) {
      // 正在取链 / 加载中不给切：这时 toggle 会把「加载」打断成一个空暂停
      if (!p.onlineBusy && !p.loading) p.togglePlay()
      return
    }
    p.playOne(toLocalTrack(row.song))
  }, [p])

  const addSong = useCallback((row: Row, position: 'end' | 'next') => {
    const t = toLocalTrack(row.song)
    queueToast([t], p.queueState.queue, position)
    p.addToQueue(t, position)
  }, [p])

  const grouped = useMemo(() => (
    tab === 'song'
      ? platforms.filter(s => songs.some(r => r.platform === s))
      : platforms.filter(s => playlists.some(x => x.source === s))
  ), [tab, platforms, songs, playlists])

  return (
    <div className="page search-page">
      <header className="lib-head">
        <div className="lib-head-left">
          <h1>在线搜索</h1>
          <span className="sr-note">搜索无需音源，播放和下载需要音源</span>
        </div>
        <div className="lib-actions">
          <div className="search-box">
            <IconSearch />
            <input
              ref={inputRef}
              value={input}
              aria-label={tab === 'song' ? '搜索歌曲' : '搜索歌单'}
              placeholder={tab === 'song' ? '搜歌名、歌手、专辑' : '搜歌单'}
              onChange={e => {
                setInput(e.target.value)
                /* 改了字就把上次 Esc 关掉的状态解除：面板应该跟着重新出现 */
                setSugDismissed(false)
                setHi(-1)
              }}
              onFocus={() => setFocused(true)}
              onBlur={() => { setFocused(false); setSugDismissed(false); setHi(-1) }}
              onKeyDown={e => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                if (e.key === 'Escape') {
                  if (sugOpen) {
                    e.preventDefault()
                    setSugDismissed(true)
                    setHi(-1)
                  } else if (input) {
                    e.preventDefault()
                    clearSearch()
                  }
                  return
                }
                /*
                 * 键盘选词：↑↓ 在「联想 + 最后那行『搜索』」之间绕圈，
                 * 回车取当前高亮，没高亮就是「搜我打的这串」。
                 */
                if (sugOpen) {
                  const n = sugList.length
                  if (e.key === 'ArrowDown') { e.preventDefault(); setHi(i => (i + 1) % (n + 1)); return }
                  if (e.key === 'ArrowUp') { e.preventDefault(); setHi(i => (i <= 0 ? n : i - 1)); return }
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    if (hi >= 0 && hi < n) submit(sugList[hi].text)
                    else submit()
                    return
                  }
                }
                if (e.key === 'Enter') submit()
              }}
              /* 手机键盘右下角显示「搜索」而不是「换行」 */
              enterKeyHint="search"
              role="combobox"
              aria-expanded={sugOpen}
              aria-controls="sr-sug"
              aria-autocomplete="list"
              spellCheck={false}
            />
            {input && (
              <button className="icon-btn" aria-label="清空搜索" onMouseDown={e => e.preventDefault()} onClick={clearSearch}>
                ×
              </button>
            )}
          </div>
          {/* 桌面按回车就行，手机上需要一颗看得见的按钮 */}
          <button className="primary-btn search-go" onClick={() => submit()}>搜索</button>

          {/*
           * 联想面板。
           *
           * 挂在 `.lib-actions` 上而不是输入框里：手机上输入框只占一行的一截，
           * 面板要跟整行同宽才好点。`onMouseDown` 拦掉默认行为——点一下联想
           * 不该先让输入框失焦（失焦会触发自动搜索，等于把人刚点的词换掉）。
           */}
          {sugOpen && (
            <div className="sr-sug" id="sr-sug" role="listbox" aria-label="搜索联想"
              onMouseDown={e => e.preventDefault()}>
              {sugList.map((it, i) => (
                <button
                  key={it.key}
                  className={'sr-sug-item' + (hi === i ? ' is-hi' : '')}
                  role="option"
                  aria-selected={hi === i}
                  onMouseEnter={() => setHi(i)}
                  onClick={() => submit(it.text)}
                >
                  <span className="sr-sug-ico" aria-hidden="true">
                    {it.kind === 'song' ? <IconMusicNote width={13} height={13} />
                      : it.kind === 'singer' ? <IconUser width={13} height={13} />
                        : <IconSearch width={13} height={13} />}
                  </span>
                  <span className="sr-sug-t">{mark(it.text, input.trim())}</span>
                  {it.kind === 'singer' && <span className="sr-sug-k">歌手</span>}
                  {it.sub && <span className="sr-sug-sub">{it.sub}</span>}
                  {it.source && (
                    <span className="sr-badge sm" data-src={it.source}>{platformName(it.source)}</span>
                  )}
                </button>
              ))}
              {sug.loading && sugList.length === 0 && (
                <div className="sr-sug-wait">正在找「{input.trim()}」…</div>
              )}
              <button
                className={'sr-sug-item sr-sug-go' + (hi === sugList.length ? ' is-hi' : '')}
                role="option"
                aria-selected={hi === sugList.length}
                onMouseEnter={() => setHi(sugList.length)}
                onClick={() => submit()}
              >
                <span className="sr-sug-ico" aria-hidden="true"><IconSearch width={13} height={13} /></span>
                <span className="sr-sug-t">搜索「{input.trim()}」</span>
                <span className="sr-sug-k">Enter</span>
              </button>
            </div>
          )}
        </div>
      </header>

      <div className="sr-bar">
        <div className="sr-tabs">
          <button className={'sr-tab' + (tab === 'song' ? ' active' : '')} onClick={() => setTab('song')}>单曲</button>
          <button className={'sr-tab' + (tab === 'playlist' ? ' active' : '')} onClick={() => setTab('playlist')}>歌单</button>
        </div>
        <div className="sr-platforms">
          {ALL_PLATFORMS.map(s => (
            <button
              key={s}
              className={'sr-plat' + (platforms.includes(s) ? ' active' : '')}
              onClick={() => togglePlatform(s)}
            >
              {platformName(s)}
            </button>
          ))}
        </div>
      </div>

      {!keyword && (history.length > 0 || hot.groups.length > 0 || hot.loading) && (
        <div className="sr-empty" ref={takeScroller}>
          {history.length > 0 && (
            <section className="sr-history" aria-label="最近搜索">
              <div className="sr-history-head">
                <span className="sr-hot-title">最近搜索</span>
                {editingHistory && (
                  <button className="link-btn danger" onClick={clearHistory}>清空全部</button>
                )}
                <button className="link-btn" aria-pressed={editingHistory}
                  onClick={() => setEditingHistory(v => !v)}>{editingHistory ? '完成' : '管理'}</button>
              </div>
              <div className={'sr-history-items' + (editingHistory ? ' editing' : '')}>
                {history.map(h => (
                  <button key={h} className="sr-ghost" title={h}
                    aria-label={editingHistory ? `删除搜索记录 ${h}` : h}
                    onClick={() => editingHistory
                      ? saveHistory(historyRef.current.filter(x => x !== h))
                      : submit(h)}>
                    <span>{h}</span>
                    {editingHistory && <span aria-hidden="true">×</span>}
                  </button>
                ))}
              </div>
            </section>
          )}

          {/*
           * 各平台热搜：关键词为空时这块才是页面的主体，不然只剩一行「最近搜索」
           * 和一大片空白。词来自各平台热歌榜前 10 首的歌名（见 `lib/hotSearch.ts`
           * 里为什么不直接用「热搜词」），点一下就是拿它去搜。
           *
           * 只显示**当前勾选**的平台：没勾的那几家在这儿出现会让「搜不到」
           * 变得莫名其妙（词看得见、点下去却没这个平台的活）。
           */}
          {hot.groups.length > 0 ? (
            <section className="sr-hot">
              <div className="sr-hot-head">
                <span className="sr-hot-title">热搜</span>
              </div>
              {hot.groups.map(g => (
                <div className="sr-hot-row" key={g.source}>
                  <span className="sr-badge sm" data-src={g.source}>{platformName(g.source)}</span>
                  <div className="sr-hot-words">
                    {g.words.map(w => (
                      <button key={g.source + w} className="sr-hot-word" onClick={() => submit(w)}>{w}</button>
                    ))}
                  </div>
                </div>
              ))}
            </section>
          ) : hot.loading ? (
            /* 四家要各取一次榜单再取一次详情，冷启动 1~2 秒：先占住位置，
               否则这块会在「什么都没有」和「突然铺满」之间跳一下 */
            <div className="sr-hot sr-hot-wait">
              <span className="sr-hot-title">热搜</span>
              <span className="sr-hot-sub">正在获取…</span>
            </div>
          ) : null}
        </div>
      )}

      {/*
       * 搜索中：内容区居中放一个转圈 + 一行小字。
       * 以前只有左上角一句「正在搜索…」，四平台并发通常要 1~3 秒，
       * 这段时间整块内容是空的——看起来像页面没反应。
       */}
      {loading && songs.length === 0 && playlists.length === 0 && (
        <div className="sr-loading" role="status" aria-live="polite">
          <span className="sr-ring" aria-hidden="true">
            <i /><i /><i />
          </span>
          <div className="sr-loading-t">正在搜索「{keyword}」</div>
          <div className="sr-loading-s">
            同时问 {platforms.map(s => platformName(s)).join(' · ')}，谁先回来先显示
          </div>
        </div>
      )}

      {errors.length > 0 && (!loading || songs.length > 0 || playlists.length > 0) && (
        <div className="sr-errors">
          {errors.map(e => (
            <span key={e.platform} className="sr-error">{platformName(e.platform)}：{e.message}</span>
          ))}
          {/* 一键重发：词没变也真的打一轮（靠 nonce），不必让人再去点输入框旁边的「搜索」 */}
          <button className="sr-retry" onClick={() => setNonce(n => n + 1)}>重试</button>
        </div>
      )}

      {busy.length > 0 && (!loading || songs.length > 0 || playlists.length > 0) && (
        <div className="sr-busy">
          {busy.map(s => platformName(s)).join(' · ')} 触发了限流，已自动跳过（稍后恢复）
        </div>
      )}

      {!loading && keyword && !songs.length && !playlists.length && !errors.length && !busy.length && (
        <div className="empty-state">没有找到「{keyword}」</div>
      )}

      {tab === 'song' && songs.length > 0 && (
        <div className="sr-list" ref={takeScroller}>
          {grouped.map(plat => {
            const rows = songs.filter(r => r.platform === plat)
            return (
              <section key={plat} className="sr-group">
                <div className="sr-group-head">
                  <span className="sr-badge" data-src={plat}>{platformName(plat)}</span>
                  <span className="sr-group-count num">{rows.length}</span>
                </div>
                {rows.map(row => {
                  const live = p.current?.id === onlineId(row.song)
                  const livePlaying = live && p.snapshot.playing
                  return (
                    <div
                      key={`${plat}:${row.song.id}`}
                      className={'sr-row' + (live ? ' live' : '') + (livePlaying ? ' playing' : '')}
                      title={live ? '点一下暂停 / 继续' : '点击播放 · 右键更多操作'}
                      /* 点行就播：不必精确点到右侧那个小三角（双击同样有效）。
                         用户点的是一首歌，不是一行表格。 */
                      onClick={() => { if (consumeLongPress()) return; playSong(row) }}
                      {...longPressProps(at => setMenu({ x: at.x, y: at.y, song: row.song }))}
                      onContextMenu={e => {
                        e.preventDefault()
                        setMenu({ x: e.clientX, y: e.clientY, song: row.song })
                      }}
                    >
                      <div className="sr-cover">
                        {/*
                         * 用 `<img>` 而不是 background-image：背景图加载失败是
                         * **静默**的，用户只看到一块空底色，没法判断是「没封面」
                         * 还是「这张图没拿下来」。`<img>` 能挂 onError——QQ 的
                         * 图床有 `y.gtimg.cn` / `y.qq.com` 两个域名，一个失败就
                         * 换另一个再试，两个都不行才藏起来（2026-12-03 用户报
                         * 「QQ 音乐搜出来的列表都没有封面图片」）。
                         */}
                        {row.song.img && (
                          <img
                            src={normalizeCoverUrl(row.song.img) ?? row.song.img}
                            alt=""
                            loading="lazy"
                            decoding="async"
                            onError={e => {
                              const el = e.currentTarget
                              /*
                               * 埋点：封面加载失败记一行真实 src。用户报「QQ 的
                               * 列表全没封面」时，这一行能直接分辨是「域名在这台
                               * 设备上不可达」还是「数据里压根没 URL」——后者
                               * 根本不会触发 onError（见下面 no-cover 那条）。
                               */
                              if (!el.dataset.alt) void bridge.trace(`sr cover fail ${el.src}`)
                              if (el.dataset.alt) {
                                void bridge.trace(`sr cover giveup ${el.src}`)
                                el.style.visibility = 'hidden'
                                return
                              }
                              const next = alternateCover(el.src)
                              if (next === el.src) { el.style.visibility = 'hidden'; return }
                              el.dataset.alt = '1'
                              el.src = next
                            }}
                          />
                        )}
                      </div>
                      <div className="sr-main">
                        <div className="sr-title">
                          {row.song.name}
                          {livePlaying && <span className="eq-mini" />}
                        </div>
                        <div className="sr-meta">
                          <span>{row.song.singer.join(' / ') || '未知歌手'}</span>
                          {row.song.albumName && <span className="sr-dot">·</span>}
                          {row.song.albumName && <span>{row.song.albumName}</span>}
                        </div>
                      </div>
                      <span className="sr-badge sm" data-src={plat}>{platformName(plat)}</span>
                      <span className="sr-dur num">{fmtTime(row.song.interval)}</span>
                      {/*
                       * 行尾三颗：收藏 / 下一首播放 / ⋯。
                       *
                       * 以前这里是「播放 / 下一首 / 加入队列」，手机 CSS 又把前三颗
                       * 砍到只剩最后一颗——于是**搜索页根本没有收藏的入口**，
                       * 想收一首搜到的歌只能先点开播一遍（用户 2026-11 反馈）。
                       * 现在对齐歌单详情页那一套（`data-acts='fav-next-more'`）：
                       * 手机上三颗常显、桌面悬停显形，动作也一致（更多里还有下载 / 加队列）。
                       */}
                      {(() => {
                        const favOn = favs.has(onlineId(row.song))
                        return (
                          <div className="sr-acts" data-acts="fav-next-more">
                            <button
                              className={'icon-btn' + (favOn ? ' on' : '')}
                              title={favOn ? '取消喜欢' : '添加到喜欢'}
                              aria-label={(favOn ? '取消喜欢 ' : '添加到喜欢 ') + row.song.name}
                              aria-pressed={favOn}
                              onClick={async e => {
                                e.stopPropagation()
                                const on = await favs.toggle(favRecOf(toLocalTrack(row.song)))
                                if (on) rememberCover(row.song.img, 0)
                                toast(on ? '已添加到喜欢' : '已取消喜欢', { ok: on })
                              }}
                            >
                              {favOn ? <IconHeartFilled width={16} height={16} /> : <IconHeart width={16} height={16} />}
                            </button>
                            <button
                              className="icon-btn"
                              title="下一首播放"
                              aria-label={'下一首播放 ' + row.song.name}
                              onClick={e => { e.stopPropagation(); addSong(row, 'next') }}
                            >
                              <IconNext />
                            </button>
                            <button
                              className="icon-btn"
                              title="更多操作"
                              aria-label={'更多操作：' + row.song.name}
                              onClick={e => {
                                e.stopPropagation()
                                const r = e.currentTarget.getBoundingClientRect()
                                setMenu({ x: Math.round(r.right), y: Math.round(r.bottom + 4), song: row.song })
                              }}
                            >
                              <IconMore width={16} height={16} />
                            </button>
                          </div>
                        )
                      })()}
                    </div>
                  )
                })}
              </section>
            )
          })}
        </div>
      )}

      {tab === 'playlist' && playlists.length > 0 && (
        <div className="sr-grid" ref={takeScroller}>
          {playlists.map(item => {
            const canOpen = item.detailSupported !== false
            const faved = bookmarks.isFav(item.source, item.id)
            return (
              <div className="sr-card-wrap" key={`${item.source}:${item.id}`}>
                <button
                  className={'sr-card' + (canOpen ? '' : ' disabled')}
                  disabled={!canOpen}
                  title={canOpen ? item.name : '该平台暂不支持查看歌单详情'}
                  onClick={() => canOpen && onOpenPlaylist({ source: item.source, id: item.id, name: item.name })}
                >
                  {/* 封面用 <img> 而不是 background-image：卡片一次几十张，
                      必须 loading="lazy" —— 四个平台各 24 条就是近百张封面，
                      iOS WKWebView 一次性全解码会在横滑切页时被系统以内存压力杀掉
                      整个 WebContent 进程（表现为「往右滑就重启」）。
                      缺图时留着底色，不至于变成一张破图 */}
                  <div className="sr-card-cover">
                    {item.cover
                      ? <img src={item.cover} alt="" loading="lazy" decoding="async"
                          onError={e => { (e.currentTarget as HTMLImageElement).style.visibility = 'hidden' }} />
                      : null}
                  </div>
                  <div className="sr-card-body">
                    <div className="sr-card-name">{item.name}</div>
                    <div className="sr-card-meta">
                      <span className="sr-badge sm" data-src={item.source}>{platformName(item.source)}</span>
                      {item.songCount ? <span className="num">{item.songCount} 首</span> : null}
                      {canOpen ? null : <span className="sr-soon">暂无详情</span>}
                    </div>
                  </div>
                </button>
                {/* 收藏：搜到别人的歌单一颗星就收到「我的 → 收藏的歌单」，
                    不用先打开详情再找入口 */}
                <button
                  className={'sr-fav' + (faved ? ' on' : '')}
                  aria-pressed={faved}
                  aria-label={faved ? '取消收藏' : '收藏歌单'}
                  title={faved ? '取消收藏' : '收藏到「我的」'}
                  onClick={() => {
                    const on = bookmarks.toggleFav({
                      source: item.source, id: item.id, name: item.name,
                      cover: item.cover, songCount: item.songCount,
                    })
                    toast(on ? `已收藏「${item.name}」` : `已取消收藏「${item.name}」`, { ok: on })
                  }}
                >
                  <IconStar width={14} height={14} />
                </button>
              </div>
            )
          })}
        </div>
      )}

      {menu && (
        <OnlineSongMenu x={menu.x} y={menu.y} song={menu.song} onClose={() => setMenu(null)} />
      )}
    </div>
  )
}
