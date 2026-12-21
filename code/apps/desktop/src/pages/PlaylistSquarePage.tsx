/**
 * 歌单广场：每个平台「此刻在推什么」。
 *
 * 和在线搜索的区别：这里**没有关键词**，打开就该有一屏能听的歌单。
 * 平台只能单选（用户要求「一屏一个平台」）：
 *   · 四个平台的中文歌单名字高度相似（「全网热歌」「抖音热歌」…），混排时
 *     扫一眼根本分不清哪个是哪家的；
 *   · 单选 + 记住选择，下次打开还是上次那个平台，切换成本只有一下点击。
 *
 * 一屏里有两段：上面的**排行榜**（热歌榜 / 飙升榜 / 新歌榜 …）和下面的推荐歌单。
 * 榜单在用户心里就是「最该听的那批歌」，比推荐歌单更常用，所以放前面；
 * 它和歌单共用详情页——`RankListItem.id` 自带 `rank:` 前缀，
 * 点进去仍然是 `getPlaylistDetail(id)`，平台层自己分流。
 *
 * 数据来自各平台的推荐位（不是搜索）：网易云的个性化推荐、QQ 按热度排的
 * 推荐歌单、酷我的热门歌单、酷狗手机站的精选集。四家的翻页语义不一样，
 * 「还有没有下一页」由平台层算好（`hasMore`），这一页不自己猜。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { PlatformBusyError, HttpError } from '@shuyin/lx-provider'
import type { HotPlaylistItem, PlatformSource, PlaylistDetail, RankListItem } from '@shuyin/lx-provider'
import { apiFor, dailyRecommend, platformName } from '../lib/online'
import { useAccount } from '../lib/platformAccount'
import { usePlaylists } from '../lib/localPlaylists'
import { KEYS, settings } from '../lib/settings'
import { toast } from '../lib/toast'
import { IconChevronRight, IconRefresh, IconStar, IconUpload } from '../components/icons'

/** 一页取多少：正好铺满一屏多两行的网格，翻页时不会「只冒出来一条」 */
const PAGE_SIZE = 24
/**
 * 慢网失败的「减量重试」台阶。
 *
 * 用户 2026-12-10：「网络慢就很大几率加载失败，网络慢一次可以少加载一点，
 * 但是不能一下就判定失败」。所以要约 24 条被打回时，别原样再打一次，
 * 直接要 12 条、再不行要 6 条 —— 同样的网络，包小了就更容易在超时前拿到。
 * 都是 PAGE_SIZE 的因数，页码换算（base ÷ 条数 + 页码）不会出现半页错位。
 */
const MIN_SIZE = 6
/** 下拉刷新：拉过这么多像素松手才真的刷（手指走的距离，不是容器的位移） */
const PTR_TRIGGER = 60
/**
 * 排行榜默认只露一行（`is-clip` 按高度裁，不是按条数），
 * 超过这个数才给「展开全部」——常见窗口一行正好 7~8 个。
 * 网易云有 65 个榜，全铺开会把「热门歌单」挤到首屏之外。
 */
const RANK_CLIP_ABOVE = 8

interface Props {
  onOpenPlaylist(p: { source: PlatformSource; id: string; name: string; cover?: string }): void
  /** 打开「导入歌单」（本地文件匹配曲库）——它以前就挂在这一页上 */
  onImport(): void
  /**
   * 这一页此刻是不是当前页。
   *
   * 广场是**常驻挂载**的（切去下载页再回来，翻到第 5 页的位置还在），代价是
   * 它只会在「首次挂载 / 切平台 / 断网重连」时取一次数——用户 2026-12-10 报
   * 「各个平台的歌单都不会更新，天天就显示那几个」：App 靠 iOS 保活几天不重启，
   * 这一页就几天不重新请求。有了这个标记，切回广场时能自己判断该不该刷一次。
   */
  active?: boolean
}

/**
 * 广场数据多久算「过期」。
 *
 * 平台的推荐位是天天变的，但没必要每次切回来都打一发请求（三家的推荐接口
 * 同秒连击会被判爬虫，见下面排行榜那段）。半小时是个折中：一天里进进出出
 * 十几次，绝大多数命中缓存，只有隔了很久才真的重取。
 */
const SQUARE_TTL = 30 * 60_000

/** 播放量：三万以下给原数，再往上换「万 / 亿」，卡片位置窄，别堆一长串数字 */
function fmtPlays(n?: number): string {
  const v = Number(n ?? 0)
  if (!v) return ''
  if (v >= 1e8) return `${(v / 1e8).toFixed(1).replace(/\.0$/, '')} 亿`
  if (v >= 1e4) return `${(v / 1e4).toFixed(1).replace(/\.0$/, '')} 万`
  return String(v)
}

/** 平台层是否真的实现了热门歌单（没实现的平台不出现胶囊，不给空壳按钮） */
const HOT_PLATFORMS: PlatformSource[] = (['wy', 'tx', 'kw', 'kg'] as PlatformSource[])
  .filter(s => !!apiFor(s)?.getHotPlaylists)

/**
 * 一张歌单卡。「热门歌单」用它，首页「我的 · 为你推荐」也是同一套——
 * 两处各写一份的话，收藏按钮的状态和样式迟早会走偏。
 */
function PlaylistCard({ item, faved, onOpen, onFav }: {
  item: HotPlaylistItem
  faved: boolean
  onOpen(): void
  onFav(): void
}) {
  const canOpen = item.detailSupported !== false
  const plays = fmtPlays(item.playCount)
  const tags = (item.tag || '').split(/[,，]/).map(x => x.trim()).filter(Boolean).slice(0, 2)
  return (
    <div className="sq-card">
      <button
        className={'sq-art' + (canOpen ? '' : ' disabled')}
        disabled={!canOpen}
        title={canOpen ? `打开「${item.name}」` : '该平台暂不支持查看歌单内容'}
        onClick={() => canOpen && onOpen()}
      >
        {item.cover
          ? (
            <img
              src={item.cover} alt="" loading="lazy" decoding="async"
              onError={e => { (e.currentTarget as HTMLImageElement).style.visibility = 'hidden' }}
            />
          )
          : <span className="sq-art-empty" aria-hidden="true" />}
        {plays && <span className="sq-plays">{plays}</span>}
        {item.intro && <span className="sq-intro">{item.intro}</span>}
      </button>
      <button
        className={'sq-fav' + (faved ? ' on' : '')}
        aria-pressed={faved}
        aria-label={faved ? '取消收藏' : '收藏歌单'}
        title={faved ? '取消收藏' : '收藏到「我的」'}
        onClick={onFav}
      >
        <IconStar width={13} height={13} />
      </button>
      <button className="sq-name" disabled={!canOpen} title={item.name} onClick={() => canOpen && onOpen()}>
        {item.name}
      </button>
      <div className="sq-meta">
        <span className="sq-tag" data-src={item.source}>{platformName(item.source)}</span>
        {item.songCount ? <span className="num">{item.songCount} 首</span> : null}
        {tags.map(t => <span className="sq-tag ghost" key={t}>{t}</span>)}
      </div>
    </div>
  )
}

export function PlaylistSquarePage({ onOpenPlaylist, onImport, active = true }: Props) {
  const bookmarks = usePlaylists()
  const [platform, setPlatform] = useState<PlatformSource>('wy')
  /**
   * 当前平台的登录态。
   *
   * 登录入口不在这页（在「我的」）：广场是「看别人」的地方，
   * 登录之后才长的「每日推荐」本来就属于「我的」；「为你推荐」只在「我的」页。
   * 这里只读登录态，用来决定这两段显示还是不显示。
   */
  const account = useAccount(platform)
  const [list, setList] = useState<HotPlaylistItem[]>([])
  const [page, setPage] = useState(1)
  const [hasMore, setHasMore] = useState(true)
  const [loading, setLoading] = useState(true)
  const [more, setMore] = useState(false)
  const [err, setErr] = useState('')
  /** 排行榜：一次给完，不分页；失败就整段不显示（它是次要信息，不再糊第二条错误） */
  const [ranks, setRanks] = useState<RankListItem[]>([])
  const [rankOpen, setRankOpen] = useState(false)
  /** 每日推荐：每个平台一份，跟着平台走（懒加载，失败就整段不显示） */
  const [daily, setDaily] = useState<PlaylistDetail | null>(null)
  const [dailyLoad, setDailyLoad] = useState(false)
  /** 每次请求一个序号：切平台那一下后发的请求可能先回来，旧结果不能盖新平台 */
  const req = useRef(0)
  /** 上一次**成功**取到数据的时刻（0 = 还没取过，见 SQUARE_TTL） */
  const lastLoadAt = useRef(0)
  /** 上一拍是不是当前页：只在 false → true 那一刻判断要不要刷新 */
  const wasActive = useRef(active)
  /**
   * 已经收进列表的 `source:id`。
   *
   * 翻页到后面，平台经常整页都是前面见过的条目（网易云、QQ 都这样）。
   * 原来只按「hasMore」判断还有没有下一页，于是：
   * 触底 → 请求 → 全是重复 → 列表长度没变 → 还停在底部 → 再触底 → …
   * 底部那句「正在加载更多…」跟着 setMore(true/false) 来回闪，
   * 用户看到的就是「滑到最下面一直一闪一闪」。
   * 现在去重后**新增为 0 就收尾**，翻页只发一次。
   */
  const seen = useRef<Set<string>>(new Set())
  /** 分页请求在飞的同步闸：`more` 是 state，同一帧里连发几次 scroll 拦不住 */
  const moreBusy = useRef(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  /**
   * 池子起点（按**条数**算，永远是「当前条数」的整数倍）。
   *
   * 广场永远只显示池子里的一段，`base` 变了就把这整段往后挪。为什么需要它：
   * 各平台「热门歌单」的第一页是按热度排的，**几乎不随时间变**，所以
   * 「重取第一页」毫无意义（用户原话「天天就显示那几个」，而且划掉后台
   * 重进也一样——2026-12-10 实测网易云那个接口连 offset 都不认，池子是固定的）。
   * 要换内容只能往后挪一段，挪到池子尾巴就回到第一页。
   *
   * 用条数而不是页数，是因为慢网重试时条数会从 24 掉到 12 / 6（见 MIN_SIZE），
   * 页码要能重新换算：`page = base ÷ 条数 + 页码`。
   */
  const baseRef = useRef(0)
  /** 下一次「重新拉一屏」用多少条：满额 24，慢网失败减半，每次重拉前先恢复满额 */
  const sizeRef = useRef(PAGE_SIZE)
  /** 当前这一屏实际用的条数。翻页必须和它对齐，否则算出来的 offset 会错位 */
  const sliceRef = useRef(PAGE_SIZE)

  /** 读上次选的平台（没选过就网易云——推荐位最稳，不用登录也有内容） */
  const [platReady, setPlatReady] = useState(false)
  useEffect(() => {
    void settings.get<PlatformSource>(KEYS.squarePlatform)
      .then(v => {
        if (v && HOT_PLATFORMS.includes(v)) setPlatform(v)
      })
      .catch(() => { /* 读不到就用默认的网易云 */ })
      /* 读盘失败也必须放行，否则这一页永远不加载 */
      .finally(() => setPlatReady(true))
  }, [])

  /* 自引用重试用：`load` 里要再调自己，直接用标识符会被 TDZ/依赖检查缠住 */
  const loadRef = useRef<((p: PlatformSource, next: number, append: boolean, retry?: number) => Promise<void>) | null>(null)

  const load = useCallback(async (p: PlatformSource, next: number, append: boolean, retry = 0) => {
    const api = apiFor(p)
    if (!api?.getHotPlaylists) {
      setErr('该平台暂不支持热门歌单')
      setLoading(false)
      return
    }
    if (append && moreBusy.current) return
    const id = ++req.current
    if (!append) {
      /* 每次重新拉一屏都先按满额试；失败减半是在下面 catch 里做的 */
      if (retry === 0) sizeRef.current = PAGE_SIZE
      /* 条数变了就把起点对齐到新条数的整数倍，否则页码换算会落到半页上。
         往上取整而不是往下：往下会退回上一屏已经看过的条目。 */
      baseRef.current += (sizeRef.current - (baseRef.current % sizeRef.current)) % sizeRef.current
    }
    const size = append ? sliceRef.current : sizeRef.current
    if (append) {
      moreBusy.current = true
      setMore(true)
    } else {
      setLoading(true)
      setErr('')
      setHasMore(true)
      setList([])
      seen.current = new Set()
    }
    let retryLater = false
    try {
      /* 翻的是「池子里的第 base ÷ 条数 + 页码 页」（见 baseRef / size） */
      const r = await api.getHotPlaylists(Math.floor(baseRef.current / size) + next, size)
      if (id !== req.current) return
      /*
       * 挪到池子尾巴了：这一页给空。
       *
       * 不是错误（空响应会先被 http.ts 抛成 204），所以直接绕回第一页再拉一次。
       * 递归只可能发生一次——绕回去之后 `baseRef` 已经是 0，进不了这个分支。
       */
      if (!append && r.list.length === 0 && baseRef.current > 0) {
        baseRef.current = 0
        void loadRef.current?.(p, 1, false)
        return
      }
      if (append) {
        // 平台翻页偶尔给重复条目（QQ 的 sin/ein 是闭区间、酷我最后一页会给满），
        // 按 source+id 去重，否则滚到底会看到同一张卡出现两次
        const add = r.list.filter(x => !seen.current.has(`${x.source}:${x.id}`))
        for (const x of add) seen.current.add(`${x.source}:${x.id}`)
        if (add.length) setList(prev => prev.concat(add))
        /*
         * 新增为 0 就当作到结尾：`r.hasMore` 有时还在 true（平台按原始条数算），
         * 继续翻只会拿到同一批，底部那句「正在加载更多…」就会一直闪。
         */
        setHasMore(r.hasMore && add.length > 0)
      } else {
        seen.current = new Set(r.list.map(x => `${x.source}:${x.id}`))
        setList(r.list)
        setHasMore(r.hasMore && r.list.length > 0)
      }
      /* 这一屏定了多少条，后面翻页就按多少条算 offset */
      sliceRef.current = size
      setPage(next)
      lastLoadAt.current = Date.now()
    } catch (e) {
      if (id !== req.current) return
      /*
       * 首屏失败：**先减量再要一次**，不是原样重发、也不是当场判死。
       *
       * 用户 2026-12-10：「网络慢就很大几率加载失败，网络慢一次可以少加载一点，
       * 但是不能一下就判定失败」。慢网下 24 条的包常常正好卡在超时线上，
       * 而要 12 条、6 条就回得来 —— 所以台阶是 24 → 12 → 6，最多三次，
       * 中间隔 1.2 秒（平台风控常见形态就是「第一次回空 / 503，隔一两秒再来就好了」）。
       * 自动重试成功的话用户什么都看不见，只有第三次也失败才亮红条。
       *
       * 4xx（除了 429）不重试：接口变了或参数不对，重发多少次都一样，白让用户等。
       * 只对首页这么做：翻页重试会让底部「正在加载更多…」闪两次。
       */
      const fatal = e instanceof HttpError && e.status >= 400 && e.status < 500 && e.status !== 429
      if (!append && retry < 2 && !fatal) {
        const smaller = Math.max(MIN_SIZE, Math.floor(size / 2))
        if (smaller !== size) sizeRef.current = smaller
        retryLater = true
        /* 重试是同一次「首屏加载」的延续：不清 list、不亮红条、不停 loading，
           用户看到的一直是骨架屏，直到成功或最后一次也失败 */
        window.setTimeout(() => { void loadRef.current?.(p, next, append, retry + 1) }, 1200)
        return
      }
      /* 翻页失败也先自己再要一次（1.2 秒）：滑到底那一下本来就已经滚出老远，
         直接亮红条等于把用户按在「加载失败」上，而多半只是这一包慢了 */
      if (append && retry < 1 && !fatal) {
        retryLater = true
        window.setTimeout(() => { void loadRef.current?.(p, next, append, retry + 1) }, 1200)
        return
      }
      if (e instanceof PlatformBusyError) {
        setErr('这个平台暂时被限流了，等一两分钟再试')
      } else if (e instanceof HttpError) {
        /*
         * 平台把底层状态码抛上来时，原文是「请求失败 503：<HTML 片段>」——
         * 用户看到一屏乱码，也不知道能不能自救。按状态码分成两句人话：
         * 5xx / 204（风控惯用「200 + 空 body」）是可以直接点重试的，
         * 4xx 是接口变了或参数不对，重试没用。
         */
        setErr(e.status >= 500 || e.status === 204
          ? `${platformName(p)}这会儿有点忙，点「重试」再要一次`
          : `${platformName(p)}返回了异常（${e.status}），稍后再试`)
      } else {
        setErr(e instanceof Error ? e.message : String(e))
      }
      if (!append) setList([])
    } finally {
      moreBusy.current = false
      /* 要自动重试就别关 loading：关一下再开，屏幕上会闪一帧空白 */
      if (id === req.current && !retryLater) {
        setLoading(false)
        setMore(false)
      }
    }
  }, [])
  /* 让 catch 里那 1.5 秒后的重试能拿到最新的 load（useCallback 的引用） */
  loadRef.current = load

  /* 首次 + 切平台：重新从第一页拉。等上次选的平台读出来再发，
     否则会先按默认的网易云打一次白工的请求（见 platReady 的说明） */
  useEffect(() => {
    if (!platReady) return
    /* 换平台就是换一个池子，起点归零 */
    baseRef.current = 0
    void load(platform, 1, false)
    scrollRef.current?.scrollTo({ top: 0 })
  }, [platform, load, platReady])

  /*
   * 切回广场时按 TTL 刷新一次。
   *
   * 只在**真的切回来**（`active` 由 false 变 true）那一刻判断，别跟上面那条
   * 首次/切平台的 effect 打架——两个都发就会一进页面打两发请求，正好踩中
   * 平台「同秒连击判爬虫」的风控。所以 `wasActive` 用 `useRef(active)` 初始化，
   * 首次挂载不会触发。
   */
  useEffect(() => {
    const came = active && !wasActive.current
    wasActive.current = active
    if (!came || !platReady) return
    if (Date.now() - lastLoadAt.current < SQUARE_TTL) return
    /* 隔了半小时以上再进来：顺手往后挪一屏，别又把同一批端上来 */
    baseRef.current += sliceRef.current
    void load(platform, 1, false)
    scrollRef.current?.scrollTo({ top: 0 })
  }, [active, platform, load, platReady])

  /*
   * 网络回来就自动重取一次。
   *
   * 这一页是常驻挂载的（切走只是平移），离线那一次失败的红条会一直挂在那儿；
   * 用户以为「广场坏了」，其实只要重发一次就好。见 HomePage 里同一套处理。
   */
  useEffect(() => {
    const up = () => { void load(platform, 1, false) }
    window.addEventListener('online', up)
    return () => window.removeEventListener('online', up)
  }, [platform, load])

  /*
   * 排行榜和歌单是两次独立请求：榜单慢/挂了不该拦住歌单。
   *
   * **但要错开**：三家国内平台的推荐接口都有「同一秒内连续请求就判成爬虫、
   * 回 200 + 空 body」的风控，而进广场的一瞬间本来会同时打出三发
   * （热门歌单 / 排行榜 / 每日推荐）。实测网易云热门歌单「第一次必失败、
   * 点重试就好」就是撞上了这个窗口。让热门歌单先走，另外两发各往后排一点。
   */
  useEffect(() => {
    if (!platReady) return
    const api = apiFor(platform)
    setRanks([])
    setRankOpen(false)
    const getRanks = api?.getRanklists?.bind(api)
    if (!getRanks) return
    let dead = false
    const timer = window.setTimeout(() => {
      if (dead) return
      getRanks()
        .then(r => { if (!dead) setRanks(r.list) })
        .catch(() => { if (!dead) setRanks([]) })
    }, 350)
    return () => { dead = true; window.clearTimeout(timer) }
  }, [platform, platReady])

  /* 每日推荐：默认**登录之后才有**，没登录和平台不支持时整块不出现。
     手机 App 里不登录就没有每日推荐，这边拿公共推荐流顶替只会让人
     拿它跟 App 逐首对照。例外是酷我（`dailyWithoutLogin: true`）：
     它的日推是免登录榜单池洗出来的，不登录也放行。 */
  useEffect(() => {
    if (!platReady) return
    setDaily(null)
    const api = apiFor(platform)
    const okDaily = !!api?.getDailyRecommend
      && (!!account?.cookie || api.dailyWithoutLogin === true)
    if (!okDaily) { setDailyLoad(false); return }
    setDailyLoad(true)
    let dead = false
    /* 排在热门歌单和排行榜之后（见排行榜那段的风控说明） */
    const timer = window.setTimeout(() => {
      if (dead) return
      dailyRecommend(platform)
        .then(d => { if (!dead) { setDaily(d); setDailyLoad(false) } })
        // 取不到就整块不显示：这一段不是主内容，不弹错误，也不拿别的歌单顶替
        .catch(() => { if (!dead) setDailyLoad(false) })
    }, 700)
    return () => { dead = true; window.clearTimeout(timer) }
  }, [platform, account?.cookie, platReady])

  /*
   * 「为你推荐」这一段已经从**歌单广场**撤掉。
   *
   * 它和首页「我的 · 为你推荐」是同一件事（按口味推歌单），放在广场里
   * 只是把 11 张卡又铺一遍——而且和下面「热门歌单」内容大面积重合
   * （同一批「私人雷达」「烟嗓男声」），一屏里看到两遍。
   * 广场只留「每日推荐 + 排行榜 + 热门歌单」，个人向内容归「我的」。
   */

  const pick = useCallback((s: PlatformSource) => {
    if (s === platform) return
    setPlatform(s)
    void settings.set(KEYS.squarePlatform, s)
  }, [platform])

  /**
   * 刷新：把这一屏换成池子里的**下一段**。
   *
   * 为什么不是「重取第一页」：第一页按热度排，几天都不动，重取几次都是同一批
   * （这个问题用户已经报过两次，第二次的原话是「我把后台划了他也没有换新的歌单」）。
   * 所以按下去是往后挪一屏，挪到池子尾巴由 load 自己绕回开头。
   */
  const refresh = useCallback(() => {
    baseRef.current += sliceRef.current
    void load(platform, 1, false)
    scrollRef.current?.scrollTo({ top: 0 })
  }, [platform, load])

  /* ---------------- 下拉刷新：滚到顶再往下拉 ---------------- */
  const ptrRef = useRef<HTMLDivElement>(null)
  const ptrTxtRef = useRef<HTMLSpanElement>(null)
  /** 正在刷的那一次（拉出来的条要等它结束再收回） */
  const ptrOn = useRef(false)

  /**
   * 拉出来的高度直接写 DOM，不走 state。
   *
   * 手指每移动一像素就 setState，等于把整页 24 张卡重渲染一遍（低端机直接掉帧）；
   * 这里要动的只有「一个 padding + 一行字」。
   */
  const paintPull = useCallback((px: number, txt?: string) => {
    const el = scrollRef.current
    if (el) el.style.paddingTop = px > 0 ? `${16 + px}px` : ''
    const box = ptrRef.current
    if (box) box.classList.toggle('on', px > 0)
    if (txt && ptrTxtRef.current) ptrTxtRef.current.textContent = txt
  }, [])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    let sy = 0
    let sx = 0
    let dy = 0
    let armed = false
    const start = (e: TouchEvent) => {
      /* 只在「已经在顶上」时接管；否则是正常的上滑看列表 */
      armed = e.touches.length === 1 && el.scrollTop <= 0 && !ptrOn.current
      if (!armed) return
      sy = e.touches[0].clientY
      sx = e.touches[0].clientX
      dy = 0
    }
    const move = (e: TouchEvent) => {
      if (!armed) return
      const d = e.touches[0].clientY - sy
      const dx = Math.abs(e.touches[0].clientX - sx)
      /* 往下拉才是刷新；以横向为主的手势交回原本的处理 */
      if (d <= 0 || d < dx) {
        if (dy) { dy = 0; paintPull(0, '下拉刷新') }
        armed = d > 0
        return
      }
      if (el.scrollTop > 0) { armed = false; dy = 0; paintPull(0, '下拉刷新'); return }
      /* 拦下原生滚动，否则手指一走页面就跟着弹 */
      e.preventDefault()
      /* 阻尼：过 90px 之后越拉越沉，免得一下拉到半屏 */
      dy = d < 90 ? d : 90 + (d - 90) * 0.3
      paintPull(dy, dy >= PTR_TRIGGER ? '松开刷新' : '下拉刷新')
    }
    const end = () => {
      if (!armed) return
      armed = false
      const d = dy
      dy = 0
      if (d >= PTR_TRIGGER) {
        ptrOn.current = true
        paintPull(48, '正在刷新…')
        refresh()
      } else {
        paintPull(0, '下拉刷新')
      }
    }
    el.addEventListener('touchstart', start, { passive: true })
    el.addEventListener('touchmove', move, { passive: false })
    el.addEventListener('touchend', end)
    el.addEventListener('touchcancel', end)
    return () => {
      el.removeEventListener('touchstart', start)
      el.removeEventListener('touchmove', move)
      el.removeEventListener('touchend', end)
      el.removeEventListener('touchcancel', end)
    }
  }, [paintPull, refresh])

  /* 刷完了（成功或失败）就把拉出来的那一条收回 */
  useEffect(() => {
    if (loading || !ptrOn.current) return
    ptrOn.current = false
    paintPull(0, '下拉刷新')
  }, [loading, paintPull])

  const onScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    if (loading || more || !hasMore || err) return
    const el = e.currentTarget
    // 离底 320px 就预取：等真的滚到底再发，用户会看到一段空白
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 320) {
      void load(platform, page + 1, true)
    }
  }, [loading, more, hasMore, err, platform, page, load])

  return (
    <div className="page sq-page">
      <header className="lib-head">
        <div className="lib-head-left">
          <h1>歌单广场</h1>
          <span className="sub">
            {/*
             * 分成两段，好让手机上只留后半句。
             *
             * 手机上页头是「副标题在左、导入歌单在右」一行，副标题只剩 232 宽：
             * 整句 26 个字塞不下，浏览器会在任意字之间断开——实测断成
             * 「…的排行 / 榜与热门歌单」，一个词被劈成两半。
             * 更关键的是前半句那四个平台名在下面平台胶囊里已经有了（还能点），
             * 在这儿再列一遍只是挤掉宽度。所以手机只显示「排行榜与热门歌单」，
             * 桌面（宽）两句照样连成一行。
             */}
            <span className="sub-sq-head">{HOT_PLATFORMS.map(s => platformName(s)).join(' · ')}</span>
            {' '}
            <span className="sub-sq-tail">
              {/* 这个「的」是给「……酷狗 的排行榜与热门歌单」连读用的；
                  手机上后半句独占一行（下一段 CSS 会把它藏掉）。 */}
              <span className="sub-sq-de">的</span>排行榜与热门歌单
            </span>
          </span>
        </div>
        <div className="lib-actions">
          {/*
           * 手动刷新（手机上还可以在顶上往下拉，见下面的 touch 处理）。
           *
           * 按下去是「往后挪一屏」而不是「重取第一页」：各平台第一页按热度排，
           * 几天都是同一批（2026-12-10 用户两次报「天天就显示那几个」「划掉后台
           * 也没换」）。挪到池子尾巴由 load 自己绕回开头。
           */}
          <button
            className="ghost-btn sq-refresh"
            disabled={loading}
            title="重新取一屏（不是在原地重放同一批）"
            onClick={refresh}
          >
            <IconRefresh width={14} height={14} />
            刷新
          </button>
          <button className="ghost-btn sq-import" onClick={onImport}>
            <IconUpload width={14} height={14} />
            导入歌单
          </button>
        </div>
      </header>

      <div className="sq-bar">
        <div className="sq-plats" role="tablist" aria-label="音乐平台">
          {HOT_PLATFORMS.map(s => (
            <button
              key={s}
              role="tab"
              aria-selected={platform === s}
              className={'sq-plat' + (platform === s ? ' active' : '')}
              onClick={() => pick(s)}
            >
              {platformName(s)}
            </button>
          ))}
        </div>
        <div className="sq-bar-right">
          <span className="sq-hint-sub">点平台换一屏，选过的会记住</span>
        </div>
      </div>

      <div className="sq-scroll" ref={scrollRef} onScroll={onScroll}>
        {/* 下拉刷新的提示条：绝对定位、不占布局，高度靠容器的 padding-top 撑（见 paintPull） */}
        <div className="sq-ptr" ref={ptrRef} aria-hidden="true">
          <span className="sq-ptr-txt" ref={ptrTxtRef}>下拉刷新</span>
        </div>
        {/* 酷我的日推免登录可用（dailyWithoutLogin），其余平台仍要登录。
            这一块**不套分节标题**：横带自己就写着「每日推荐」，
            再加一行 h2 就是同一个词并排两遍，也是它看着别扭的一半原因。 */}
        {(account || apiFor(platform)?.dailyWithoutLogin === true)
          && !!apiFor(platform)?.getDailyRecommend && (dailyLoad || daily) && (
          <button
            className={'sq-daily' + (daily ? '' : ' is-loading')}
            disabled={!daily}
            title={daily ? '打开今天的推荐' : '正在取今天的推荐…'}
            onClick={() => daily && onOpenPlaylist({
              source: platform, id: `daily:${platform}`, name: '每日推荐', cover: daily.cover,
            })}
          >
            <span
              className="sq-daily-art"
              style={daily?.cover ? { backgroundImage: `url(${daily.cover})` } : undefined}
            >
              {!daily?.cover && <span className="sq-daily-ph" aria-hidden="true" />}
            </span>
            <span className="sq-daily-txt">
              <span className="sq-daily-name">每日推荐</span>
              <span className="sq-daily-sub">
                {daily ? `${daily.songs.length} 首 · 每天更新` : '正在取今天的推荐…'}
              </span>
            </span>
            <span className="sq-daily-go" aria-hidden="true">
              <IconChevronRight width={14} height={14} />
            </span>
          </button>
        )}

        {ranks.length > 0 && (
          <section className="sq-sec">
            <div className="sq-sec-head">
              <h2>排行榜</h2>
              <span className="sq-sec-n">{ranks.length} 个</span>
              {ranks.length > RANK_CLIP_ABOVE && (
                <button className="sq-sec-more" onClick={() => setRankOpen(v => !v)}>
                  {rankOpen ? '收起' : '展开全部'}
                </button>
              )}
            </div>
            <div className={'sq-ranks' + (rankOpen ? '' : ' is-clip')}>
              {ranks.map(r => {
                // 有分组就先显分组（「官方」「巅峰榜」），没有就用首数兜住那一行
                const sub = r.group || (r.songCount ? `${r.songCount} 首` : fmtPlays(r.playCount))
                return (
                  <button
                    key={r.id}
                    className="sq-rank"
                    title={r.intro || `打开「${r.name}」`}
                    onClick={() => onOpenPlaylist({ source: r.source, id: r.id, name: r.name, cover: r.cover })}
                  >
                    <span className="sq-rank-art">
                      {r.cover
                        ? (
                          <img
                            src={r.cover} alt="" loading="lazy" decoding="async"
                            onError={e => { (e.currentTarget as HTMLImageElement).style.visibility = 'hidden' }}
                          />
                        )
                        : <span className="sq-rank-ph" aria-hidden="true">{r.name.slice(0, 1)}</span>}
                    </span>
                    <span className="sq-rank-name">{r.name}</span>
                    {sub && <span className="sq-rank-sub">{sub}</span>}
                  </button>
                )
              })}
            </div>
          </section>
        )}

        <div className="sq-sec-head sq-sec-head-pl">
          <h2>热门歌单</h2>
        </div>

        {loading && (
          <div className="sq-grid" aria-hidden="true">
            {Array.from({ length: 12 }).map((_, i) => (
              <div className="sq-sk" key={i}>
                <div className="sq-sk-cover" />
                <div className="sq-sk-line" />
                <div className="sq-sk-line short" />
              </div>
            ))}
          </div>
        )}

        {!loading && err && (
          <div className="sq-err">
            <span>{err}</span>
            <button className="ghost-btn" onClick={() => void load(platform, 1, false)}>
              <IconRefresh width={13} height={13} />
              重试
            </button>
          </div>
        )}

        {!loading && !err && !list.length && (
          <div className="empty-state">
            <div className="title">这个平台这会儿没有推荐歌单</div>
            <div className="sub">换一个平台看看，或者稍后再来</div>
          </div>
        )}

        {!loading && list.length > 0 && (
          <div className="sq-grid">
            {list.map(item => (
              <PlaylistCard
                key={`${item.source}:${item.id}`}
                item={item}
                faved={bookmarks.isFav(item.source, item.id)}
                onOpen={() => onOpenPlaylist({ source: item.source, id: item.id, name: item.name, cover: item.cover })}
                onFav={() => {
                  const on = bookmarks.toggleFav({
                    source: item.source, id: item.id, name: item.name,
                    cover: item.cover, songCount: item.songCount,
                  })
                  toast(on ? `已收藏「${item.name}」` : `已取消收藏「${item.name}」`, { ok: on })
                }}
              />
            ))}
          </div>
        )}

        {/*
         * 底部这一行**常驻**，只换文字。
         * 原来「正在加载更多…」和「— 就到这儿了 —」是两块分开的条件渲染：
         * 每翻一页都先长出来、再撤掉，页面高度跟着弹一下——
         * 和上面「去重后还继续翻」叠在一起，就是用户说的「一闪一闪」。
         */}
        {!loading && !err && list.length > 0 && (
          <div className="sq-end">
            {more
              ? '正在加载更多…'
              : !hasMore ? `— 就到这儿了 · 共 ${list.length} 个歌单 —` : ''}
          </div>
        )}
      </div>
    </div>
  )
}
