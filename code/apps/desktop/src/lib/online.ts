/**
 * 在线音乐层（模块级单例）。
 *
 * 三块拼在一起：
 *   1. 平台 API（搜索 / 歌单 / 歌词 / 封面）—— 走 Rust `net_request` 绕 CORS
 *   2. 音源脚本（SourceManager + Worker 宿主）—— 只负责把「搜到的歌」换成「能播的直链」
 *   3. 在线曲目注册表 —— 队列里只放 `LocalTrack`，在线曲目靠 id 前缀 + 这张表还原上下文
 *
 * 为什么曲目还要伪装成 LocalTrack：队列状态机（@shuyin/core）和整个播放条 /
 * 歌词 / 频谱 UI 全是按 LocalTrack 写的。加一个平行类型会把改动扩散到几十个文件；
 * 只在这一层做映射，播放源分支在 PlayerProvider 的 startLoad 里，符合「不改播放核心」。
 */
import { parseLrc, plainLyricLines, type LyricsDoc, type LocalTrack } from '@shuyin/core'
import {
  PLATFORM_NAMES, SoftVerifyError, SourceManager, enrichMusicInfo,
  createPlatformApis,
  type PlatformApi, type PlatformSource, type PlaylistDetail, type SearchSong,
  type HotPlaylistResult, type HotPlaylistItem,
  type HttpClient,
} from '@shuyin/lx-provider'
import { createTauriHttpClient } from './tauriNet'
import { createLxWorkerHost } from './lxWorkerHost'
import { bridge } from './bridge'
import { KEYS, settings } from './settings'
import { bootPlatformAccounts, cookieOf, setProfileLoader, accountOf } from './platformAccount'
import { bareTitle, lyricName, sameLyricVersion, titleMismatch, versionMismatch } from './titleMatch'
import { normalizeCoverUrl } from './coverHost'
import * as sourceHealth from './sourceHealth'
import { createBuiltinSource } from './builtinSource'

/* ------------------------------------------------------------------ */
/* 单例                                                                */
/* ------------------------------------------------------------------ */

/** 原始客户端：音源脚本那条链用它（第三方脚本的出网行为保持原样，别塞账号 cookie） */
export const onlineHttp = createTauriHttpClient()

/**
 * 隐藏兜底音源：后台/前台共用同一份脚本，启动后静默拉远端新版并缓存。
 * 不进入 sourceManager 的列表与设置页；只有用户导入并启用了音源时才会在
 * SourceManager 内部被挂到用户音源之后（见 fallbackCode 注释）。
 */
export const builtinSource = createBuiltinSource(onlineHttp)

/**
 * 平台 API 用的客户端 = 原始客户端 + 账号 cookie。
 *
 * 为什么在这一层拼而不是各平台自己写：cookie 是**按域名**归属的，
 * 而每个平台的接口分散在十几个 host 上；在请求出口统一加一次，
 * 平台层（以及以后新加的接口）一行都不用改。
 * 只在登录过该平台时才有 cookie，未登录时行为和以前完全一致。
 */
const COOKIE_HOSTS: Array<[RegExp, PlatformSource]> = [
  [/(^|\.)music\.163\.com$/i, 'wy'],
  // QQ 音乐的接口散在 y.qq.com 的子域上（u./c./i.），凭证（qm_keyst / qqmusic_key）
  // 落在 .y.qq.com。以前这里只挂了网易云，QQ 登录成功也等于没登录——
  // musicu 的所有登录态接口都拿不到 comm.uin/authst，界面就一直没有「每日推荐 / 我的歌单」。
  [/(^|\.)y\.qq\.com$/i, 'tx'],
  // 酷我：接口在 nplserver./wapi./search.kuwo.cn，登录凭证（userid / kw_token）落在 .kuwo.cn
  [/(^|\.)kuwo\.cn$/i, 'kw'],
  // 酷狗：gateway./mobiles./m.kugou.com，登录凭证（KuGoo / token / userid）落在 .kugou.com
  [/(^|\.)kugou\.com$/i, 'kg'],
]

/** 合并 cookie：同名以调用方（平台自己那几条 appver 之类的）为准，登录凭证补在后面 */
function mergeCookie(existing: string | undefined, login: string): string {
  const bag = new Map<string, string>()
  for (const part of (existing ?? '').split(';')) {
    const [k, ...rest] = part.split('=')
    const name = k?.trim()
    if (name) bag.set(name, rest.join('=').trim())
  }
  for (const part of login.split(';')) {
    const [k, ...rest] = part.split('=')
    const name = k?.trim()
    if (name && !bag.has(name)) bag.set(name, rest.join('=').trim())
  }
  return [...bag].map(([k, v]) => `${k}=${v}`).join('; ')
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

const apiHttp: HttpClient = {
  async request(opts) {
    const host = hostOf(opts.url)
    const platform = host ? COOKIE_HOSTS.find(([re]) => re.test(host))?.[1] : undefined
    const login = platform ? cookieOf(platform) : undefined
    if (!login) return onlineHttp.request(opts)
    const headers = { ...(opts.headers ?? {}) }
    const key = Object.keys(headers).find(k => k.toLowerCase() === 'cookie')
    headers[key ?? 'Cookie'] = mergeCookie(key ? headers[key] : undefined, login)
    return onlineHttp.request({ ...opts, headers })
  },

  /** 给平台层读 uin / 票据用（QQ 的 musicu 要把它们写进 comm） */
  cookieFor(url) {
    const host = hostOf(url)
    const platform = host ? COOKIE_HOSTS.find(([re]) => re.test(host))?.[1] : undefined
    return platform ? cookieOf(platform) : undefined
  },
}

const APIS = createPlatformApis(apiHttp)
const API_MAP = new Map<PlatformSource, PlatformApi>(APIS.map(a => [a.source, a]))

/* 账号资料由平台层取，platformAccount 只管存——依赖方向单向：
   这里 import 它，它不 import 这里（否则循环引用会把模块初始化顺序搞乱）。
   平台层没接账号接口（QQ / 酷狗 / 酷我 目前就是这样）时**抛错而不是回 null**：
   `null` 的意思是「平台明确说没登录」，那会让这三家一登录就被自己的校验踢下线；
   抛错落到 `unknown`，凭证先留着。 */
setProfileLoader(source => {
  const api = apiFor(source)
  if (!api?.getAccount) return Promise.reject(new Error(`${source} 暂不支持查看账号资料`))
  return api.getAccount()
})
void bootPlatformAccounts()

export function apiFor(source: PlatformSource): PlatformApi | undefined {
  return API_MAP.get(source)
}

export function platformName(source: PlatformSource): string {
  return PLATFORM_NAMES[source] ?? source
}

/**
 * 校验用的「这首歌本来该有多长」是**随每次取链传下去**的，不再是模块级变量。
 *
 * 以前用模块级 `expect`（注释里写着「并发时后一轮覆盖前一轮可以接受」）。
 * 那条假设在「多个平台同时开跑」之后就不成立了：自家平台和兜底平台是并行的，
 * 后设的那次会把前面那次的时长覆盖掉，于是校验拿着**另一个平台那条**的时长去判，
 * 正常文件也会被判成「不是这首歌」。现在走 `getMusicUrl` 的 `expectDuration`。
 */

/** 平均码率的合理区间（kbps）。真音乐在 64~5000 之间，越过这两条线基本可以确定不是这首歌 */
const MIN_KBPS = 48
const MAX_KBPS = 6500


export const sourceManager = new SourceManager({
  host: createLxWorkerHost({ client: onlineHttp }),
  fallbackCode: () => builtinSource.code(),
  /**
   * 出链后真拉一次（Range 2KB）：签名过期 / 要 Referer / 返回 HTML 错误页都在这步暴露，
   * 挡在播放器前面，用户就不会看到「搜得到、点一首坏一首」。
   *
   * 2026-10 追加：**顺便校验「这个文件是不是这首歌」**。
   * 有些源对拿不到版权的歌不回错误，而是回一段试听 / 静音 / 甚至别的歌——
   * 播出来就是「封面写着富士山下，声音不是它」。用总字节数除以曲目时长得到平均码率，
   * 落在正常区间之外就判这一档失败，让降级链继续换档 / 换源。
   */
  verify: async (url, exp) => {
    // 时长太短（<45s）的歌不判：搜索结果给的时长误差在里面占比太大
    // 连探测都省掉——这一步是真实网络请求，不值得为校验不了的歌付这笔钱
    const want = exp?.duration ?? 0
    if (want < 45) return
    const info = await bridge.probeAudioInfo(url)
    /*
     * 非 2xx = 地址本身不可用（签名过期 / 要不要 Referer / 已下架）。
     * **硬失败**：这种地址放给播放器只会换来一条「源错误」，不如在这一步就换源。
     * 只在 status 明确 >= 400 时判——有些服务器对 Range 请求回 206/304，
     * 还有少数干脆不回状态（0），那些不能当失败。
     */
    if (info.status >= 400) throw new Error(`直链返回 HTTP ${info.status}（地址可能已过期）`)
    /*
     * 下面的失败分「软」「硬」两类，这个区分决定了**网络慢的时候能不能出声**：
     *
     *   硬：文件里写着另一首歌 / 另一个版本 —— 放出来就是错的，绝不放过；
     *       时长不到声明的一半 —— 那是试听片段，放出来用户听到 30 秒就断了。
     *   软：码率偏低、时长差十几秒、探测超时 —— 多半是「平台时长标得糙」或「网慢」。
     *       严格路径全灭之后允许拿它兜底（见 SoftVerifyError），否则用户看到的是
     *       「洛雪能播，你这儿没有可用音源」。
     */
    if (info.total && info.total > 0) {
      const kbps = (info.total * 8) / want / 1000
      if (kbps < MIN_KBPS || kbps > MAX_KBPS) {
        /* 码率低到 48 以下更像「30 秒试听被当成整首」：样本太短，按硬失败处理 */
        const msg = `音频与歌曲信息不符（约 ${Math.round(kbps)} kbps / ${Math.round(want)} 秒）`
        if (kbps < MIN_KBPS) throw new Error(msg)
        throw new SoftVerifyError(url, '', msg)
      }
    }
    /*
     * 硬指标：文件头里的真实时长。
     *
     * 2026-10 实测踩到的：搜「花海 (DJ 阿若版)」（声明 210 秒），某个音源给的 FLAC
     * 解出来是邓紫棋《唯一》——253.7 秒，标签里连专辑都写着 T.I.M.E.。
     * 旧的平均码率校验算出来 1943 kbps，正落在合理区间，完全拦不住；
     * 而听感上是「标题写着花海，耳机里唱的是唯一」，用户第一秒就发现了。
     *
     * 同一首歌的翻唱 / 重制最多差几秒，差几十秒就是另一首歌。
     * 容差取「10 秒」和「6%」里更宽的那个：既挡住错歌，又不误杀
     * 平台时长本来就标得糙的那些（官方 3:30、实际 3:41 这种很常见）。
     */
    const tol = Math.max(10, want * 0.06)
    if (info.duration > 0 && Math.abs(info.duration - want) > tol) {
      const msg = `音源给的不是这首歌（实际 ${Math.round(info.duration)} 秒 / 应为 ${Math.round(want)} 秒）`
      /*
       * 短到不足声明时长的 60% —— 试听片段、截断文件、"前奏版"。
       * 这个**必须硬拦**：放出来用户听三十秒就没了，比播不了更让人困惑。
       * 其余的（长十几秒 / 短十几秒）更像平台时长标得糙，留作兜底候选。
       */
      if (info.duration < want * 0.6) throw new Error(msg)
      throw new SoftVerifyError(url, '', msg)
    }
    /*
     * 最后一道：**音频文件自己写的歌名**。
     *
     * 时长拦不住「长度几乎一样的两首歌」。实测栽过两次：
     *   · 《花海》→ 邓紫棋《唯一》（253.7 秒）
     *   · 《孤勇者》（256 秒）→ 还是《唯一》（253.7 秒，差 2.3 秒，稳稳在 6% 容差里）
     * 两次都是某个音源把这条 id 解析成了别处的文件，校验全绿、耳机里是另一首歌。
     *
     * 文件里带着 TITLE 就是硬证据。只在**两边都有正经歌名**且互相完全不包含时判失败：
     *   · 标签是空的（大量 m4a / 无标签源）→ 跳过，不误杀
     *   · 「花海」vs「花海 (DJ 阿若版)」→ 去掉括号后缀后互相包含 → 放行
     *   · 「孤勇者」vs「唯一」→ 完全不沾边 → 判失败，让降级链换下一档 / 换源
     */
    const tagTitle = (info.title || '').trim()
    if (titleMismatch(tagTitle, exp?.title)) {
      throw new Error(`音源给的不是这首歌（文件里写的是《${tagTitle}》）`)
    }
    /*
     * 最后一道之二：**版本**。
     *
     * 上面那条只比「核心歌名」——括号里的东西整块被丢掉，于是
     * 《寂寞才说爱》和《寂寞才说爱 (DJ版)》被当成同一首。用户 2026-11 报的就是
     * 「日推点原版，出来的是 DJ 版，歌词还全对不上」。
     * 文件标签里写着 DJ / 混音 / 伴奏，而我们要的是原版 → 判失败，让降级链
     * 换源、换平台（跨平台那条会按版本扣分，挑到真正的原版）。
     */
    if (versionMismatch(tagTitle, exp?.title)) {
      throw new Error(`音源给的是另一个版本（文件里写的是《${tagTitle}》，要的是《${exp?.title ?? '原版'}》）`)
    }
  },
})

/*
 * 音源体检接线（见 lib/sourceHealth.ts）。
 *
 * 两条线，方向相反：
 *   · 取链的**真实结局** → 体检记账（最硬的证据，能抓到「域名活着但接口挂了」）；
 *   · 体检判出的**失效名单** → SourceManager，只用来把它们排到降级链末尾。
 *
 * 两边互不 import：体检模块不认识 SourceManager，这里做唯一的粘合点。
 */
sourceHealth.bindTargets(() =>
  sourceManager.list().map(s => ({ id: s.id, name: s.name, outbound: s.outbound })))
sourceManager.onResult = e => sourceHealth.note(e)
sourceHealth.subscribe(() => sourceManager.setUnhealthy(sourceHealth.downIds()))

/**
 * 「一条音源都没有」——没导入，或者导入了但全被关掉。
 *
 * 单独一个类型是为了让播放器那边能区别对待：这不是「这首歌放不了」，
 * 而是「现在整台机器没有在线播放的引擎」。所以不该跳下一首
 * （每首都会一样失败，一路跳完整个歌单），也不该把这首歌标死。
 *
 * 2026-12-03 用户反馈：没导音源时提示和「取链失败」长得一样，
 * 会把人骗去查网络。
 */
export class NoSourceError extends Error {
  readonly kind: 'empty' | 'disabled'

  constructor(kind: 'empty' | 'disabled') {
    super(kind === 'empty'
      ? '还没有导入音源：先在「设置 → 在线音源」里导入一个'
      : '在线音源都被关掉了：去「设置 → 在线音源」打开一个')
    this.name = 'NoSourceError'
    this.kind = kind
  }
}

/* ------------------------------------------------------------------ */
/* 跨平台兜底缓存                                                       */
/* ------------------------------------------------------------------ */

/**
 * 「同一首歌在别的平台上的那条」。
 *
 * 为什么需要这张表：第三方音源经常**只有某一个平台**能出链接
 * （比如网易云挂了、酷狗还有），而用户搜到的这条是挂在网易云上的。
 * 让用户自己点「换源」「换平台」是把实现细节推给用户，体感就是「这软件不好用」。
 * 一旦兜底成功，这里记下「这首 → 酷狗那条」，下次直接走它，省掉一轮必然失败的等待。
 */
const subs = new Map<string, SearchSong>()

/** 这首歌**实际**会从哪个平台取链（兜底过就是兜底那次的结果） */
export function effectiveSong(trackId: string): SearchSong | undefined {
  return subs.get(trackId) ?? registry.get(trackId)
}

/** 兜底换过平台时给 UI 用的一句话；没换过返回 null */
export function substitutedTo(trackId: string): SearchSong | null {
  return subs.get(trackId) ?? null
}

export function forgetSubstitute(trackId: string) {
  subs.delete(trackId)
}

/* ------------------------------------------------------------------ */
/* 在线曲目 ↔ LocalTrack                                               */
/* ------------------------------------------------------------------ */

const ONLINE_PREFIX = 'online:'

/** id 形如 `online:wy:3381542797` */
export const onlineId = (s: { source: PlatformSource; id: string }) => `${ONLINE_PREFIX}${s.source}:${s.id}`

export const isOnlineTrack = (t: { id: string } | null | undefined): boolean =>
  !!t && t.id.startsWith(ONLINE_PREFIX)

/**
 * 「这条不是歌，是旧版误落盘的播放缓存副本」。
 *
 * 0.6.96 及更早，播放缓存复用了「下载」那条命令，缓存文件被发布到了公共音乐
 * 目录，名字是 `online_<平台>_<歌曲id>.<ext>`（见 `DownloadStore.isCacheCopyName`）。
 * 这些文件被系统媒体库收成了正常的歌：流式落盘没有 ID3，标题就取了文件名。
 * 于是曲库里多出一批「online_wy_1341482370 / 未知歌手」的条目，点开还能响，
 * 播放条上赫然写着文件名。
 *
 * 用户 2026-11 报的「标题偶尔变成 online_tx_xxx.mp3」就是它——不是标题渲染出错，
 * 是队列里真的躺着这样一条**本地曲目**。
 *
 * 壳里已经不再收录它们（`Library.kt` 的 `name.startsWith("online_")`），
 * 但用户手机上那份队列存档还是旧的：恢复时把非在线曲目、标题却是这个形状的
 * 条目丢掉，否则它会一直跟着队列跑到下一次存盘。
 */
export function isCacheCopyTrack(t: { id: string; title?: string } | null | undefined): boolean {
  if (!t || isOnlineTrack(t)) return false
  return /^online_[a-z]{2}_[0-9a-z]+(\.\w{2,5})?$/i.test((t.title ?? '').trim())
}

const registry = new Map<string, SearchSong>()

/* 搜索结果落盘：重启后队列里那些在线曲目还能播。
   以前只放在内存里，退出再进就「曲目已失效」，用户只能重新搜一遍。 */
const REG_KEY = 'online.songs'
/**
 * 注册表最多留多少条。
 *
 * 2026-11 从 300 提到 1500：一张洛雪歌单动辄三四百首，导入后这些 id 全得靠
 * 注册表还原（歌单只存 id）。300 的窗口装不下一张歌单，重启后前半张会直接
 * 变成「找不到的 id」——歌单里凭空少歌，而且没有任何提示。
 * 单条 SearchSong 约 0.4KB，1500 条约 600KB 存档，安卓的 localStorage 也装得下。
 */
const REG_KEEP = 1500
let regBooted: Promise<void> | null = null
let regTimer = 0

function bootRegistry(): Promise<void> {
  if (!regBooted) {
    regBooted = settings.get<SearchSong[]>(REG_KEY).then(list => {
      if (!Array.isArray(list)) return
      for (const s of list) {
        if (!s?.id || !s.source) continue
        registry.set(onlineId(s), s)
      }
    }).catch(() => { /* 读不到就当空 */ })
  }
  return regBooted
}

/**
 * 等在线曲目注册表从存档里读出来。
 * 恢复播放队列时要先等它：队列里那些 `online:…` 曲目只能从这里还原，
 * 没等的话一整条在线队列会被当成「找不到的 id」丢光（重启后播放列表变空）。
 */
export const ensureRegistry = (): Promise<void> => bootRegistry()

/**
 * 「钉住」的曲目：播放队列里正在用的那些。
 *
 * 注册表只留最近 [REG_KEEP] 条搜索结果。用户隔几天再打开，队列里那几首
 * 早被新搜索刷出去了 —— 恢复播放时 `songOf` 返回 undefined，界面上就是
 * 「每次打开都提示音源问题，但去歌单里点同一首又能播」（2026-11 华为实测：
 * 队列 23 首**全部**不在注册表里）。
 * 队列里的歌不参与淘汰，避免这个死循环。
 */
const pinned = new Set<string>()

/** 队列变化时由播放层调一次：这批 id 永远留在注册表里 */
export function pinSongs(ids: Array<string | null | undefined>): void {
  pinned.clear()
  for (const id of ids) if (id) pinned.add(id)
}

function persistRegistry() {
  window.clearTimeout(regTimer)
  regTimer = window.setTimeout(() => {
    // 只留最近的 REG_KEEP 条：Map 的插入顺序就是使用顺序，超出从头砍
    const all = [...registry.values()]
    const keep = all.slice(Math.max(0, all.length - REG_KEEP))
    /* 队列里的歌必须留下：被挤掉就等于「这首歌的搜索信息丢了」 */
    const kept = new Set(keep.map(s => onlineId(s)))
    for (const id of pinned) {
      if (kept.has(id)) continue
      const s = registry.get(id)
      if (s) { keep.push(s); kept.add(id) }
    }
    void settings.set(REG_KEY, keep).catch(() => {})
  }, 1200)
}

export function songOf(trackId: string): SearchSong | undefined {
  return registry.get(trackId)
}

/**
 * 按 id 还原一条可渲染 / 可播放的曲目（**只对在线曲目有用**）。
 *
 * 本地歌单里除了曲库曲目，还可能存着从平台歌单收进来的在线曲目 id
 * （`online:平台:歌曲id`）。它们不在曲库里，渲染歌单时得靠注册表还原，
 * 否则「加入歌单」加进去的歌会凭空消失。
 */
export function trackOfId(trackId: string): LocalTrack | undefined {
  const s = registry.get(trackId)
  return s ? toLocalTrack(s) : undefined
}

/** 注册表还没从存档里读出来时（冷启动直接点播放）先等它一下 */
export async function songOfAsync(trackId: string): Promise<SearchSong | undefined> {
  await bootRegistry()
  return registry.get(trackId)
}

/** 把平台搜索结果登记进注册表，并转成可入队的 LocalTrack */
export function toLocalTrack(song: SearchSong): LocalTrack {
  const id = onlineId(song)
  registry.set(id, song)
  persistRegistry()
  return {
    id,
    // 在线曲目没有本地路径：播放时走 play_url，其余 UI 只看 title/artist/cover
    path: '',
    title: song.name,
    artist: song.singer.join(' / '),
    album: song.albumName,
    duration: song.interval,
    format: 'mp3',
    bitrate: null,
    sampleRate: null,
    cover: normalizeCoverUrl(song.img) ?? null,
    mtime: 0,
    size: 0,
  }
}

export const toLocalTracks = (songs: SearchSong[]): LocalTrack[] => songs.map(toLocalTrack)

/* ------------------------------------------------------------------ */
/* 每日推荐                                                            */
/* ------------------------------------------------------------------ */

/** 当天日期键（本地时区）：推送内容按天变，当天内保持不变 */
function dayKey(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 一天的缓存：切页面 / 反复点进详情不重复打网络 */
const DAILY = new Map<string, { day: string; data: PlaylistDetail }>()

/**
 * 丢掉每日推荐缓存。
 *
 * 登录 / 退出后必须调：缓存里那份是「换账号之前」取回来的
 * （日推是账号专属的 30 首），不清就会一直显示上一个账号的。
 */
export function clearDailyCache() {
  DAILY.clear()
  MINE.clear()
}

/** 「我建的歌单」缓存：一次会话里变化很少，登录 / 退出（clearDailyCache）时清掉 */
const MINE = new Map<string, { at: number; data: HotPlaylistResult | null; error?: string }>()
const MINE_TTL = 10 * 60_000

/** 「我的歌单」的取数结果：`error` 只在**真的失败**时才有值（未登录不算） */
export interface MinePlaylists {
  list: HotPlaylistItem[]
  error?: string
}

/**
 * 登录账号自己建的歌单（「我的」页面用）。
 *
 * 未登录直接返回空，**不发请求**：平台会回 301，白白多一条错误日志。
 * 缓存键带账号，换号之后不能还显示上一个人的歌单。
 *
 * 为什么要单独返回 `error`：酷狗的云歌单只认 App 签发的 token，用网页登录
 * 拿到的凭证打过去会回 `20017`。以前这里把异常吞成 `null`，界面看起来
 * 就是「登录了，但一张歌单都没有」——用户完全不知道是接口拿不到。
 *
 * **失败的结果绝对不写缓存**（2026-11 修）。以前成功、失败都塞进 `MINE`：
 * 断网那次拿到的 error 会被当成「10 分钟内的有效答案」，
 * 连调用方那句「失败重试一次」也会命中同一份缓存——重试照样拿回同一个错误，
 * 用户看到的就是「第一次没联网，之后它一直是加载失败」。
 * 现在失败只返回、不入表；`force` 连成功缓存也跳过，给「重试」按钮用。
 */
export async function minePlaylists(
  source: PlatformSource,
  opts: { force?: boolean } = {},
): Promise<MinePlaylists> {
  const api = apiFor(source)
  const acc = accountOf(source)
  if (!api?.getUserPlaylists || !acc) return { list: [] }
  const key = `${source}:${acc.userId || acc.cookie.slice(-24)}`
  if (!opts.force) {
    const hit = MINE.get(key)
    if (hit && Date.now() - hit.at < MINE_TTL) return { list: hit.data?.list ?? [], error: hit.error }
  }
  try {
    const data = await api.getUserPlaylists()
    MINE.set(key, { at: Date.now(), data })
    return { list: data?.list ?? [] }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    return { list: [], error }
  }
}

/**
 * 同上，只要结果（拿不到就是 `null`）。
 *
 * 保留这个签名是因为调用方多数只关心列表；需要解释「为什么没有」的地方
 * 用 `minePlaylists`。
 */
export async function userPlaylists(source: PlatformSource): Promise<HotPlaylistResult | null> {
  const { list } = await minePlaylists(source)
  return list.length ? { list, hasMore: false, source } : null
}

/**
 * 某个平台的「每日推荐」。多数平台（wy/tx/kg）= **账号自己的那份**，和手机 App
 * 里点开每日推荐看到的是同一批歌。
 *
 * 例外是酷我：App 日推只认合作方 AppId（`code=10004`，2026-10 结案），第三方
 * 拿不到账号那份，所以 kw 的实现是「飙升榜 + 按天洗牌」——免登录可用、按天
 * 变化，但内容是榜单池不是官方日推，歌单名里写清楚了。它声明
 * `dailyWithoutLogin: true`，未登录也放行；其余平台维持老规矩。
 *
 * 三条硬规矩：
 *   · 未登录直接抛错（kw 除外），**不拉公共推荐流冒充**——手机 App 未登录就
 *     没有每日推荐，这边也不能自己造一个「今日精选」出来给人对照；
 *   · 平台没实现 `getDailyRecommend` 同样抛错，由界面整块不显示，
 *     不做「拿热门歌单顶替」这种假数据（四家现在都已实现：wy/tx/kg/kw）；
 *   · 不再有「取不到就换一个歌单」的兜底，失败就是失败。
 */
export async function dailyRecommend(source: PlatformSource): Promise<PlaylistDetail> {
  const api = apiFor(source)
  if (!api) throw new Error('该平台暂不可用')
  if (!api.getDailyRecommend) throw new Error('该平台没有每日推荐')
  const acc = accountOf(source)
  if (!acc && api.dailyWithoutLogin !== true) throw new Error('登录后才能看每日推荐')
  // 缓存键带账号：换号之后不能还显示上一个人的 30 首；免登录的 kw 用固定 'anon'
  // 优先用 userId；资料接口没回来的那次退回 cookie 尾部（一样能区分会话）
  const who = acc ? (acc.userId || acc.cookie.slice(-24)) : 'anon'
  const key = `${source}:${who}:${dayKey()}`
  const hit = DAILY.get(key)
  if (hit) return hit.data

  const data = await api.getDailyRecommend()
  /*
   * 平台层没给封面时，用第一首歌的专辑图顶上：每日推荐那张卡和详情页头图
   * 都是「有封面才画」的，`cover` 空着就是一块空白（网易云 v2 接口就是这么空的）。
   */
  const filled: PlaylistDetail = data.cover ? data : { ...data, cover: data.songs[0]?.img }
  DAILY.set(key, { day: dayKey(), data: filled })
  return filled
}

/**
 * 混排时的「一家贡献几首」。
 *
 * 四家各 8 首 → 32 首，正好是「打开就能连着听一两个小时」的量；
 * 再多意义不大（用户听完前几首就会切歌单），而且会拖慢首屏。
 *
 * 这也是滑块上每一块**默认**占的宽度：四家各 8 首 = 一条平均分的条。
 */
export const MIX_PER = 8

/**
 * 单家上限。
 *
 * 滑块让用户把总数按比例分给几家，某一家完全可能被分到十几首
 * （「今天就想多听网易云」）。这里不能再用 `MIX_PER` 卡上限——
 * 砍回 8 首会直接破坏「拖完总数不变」这件事。
 */
const MIX_CAP = 32

/** 混排只收这几家：和「歌单广场」的平台列表保持一致 */
const MIX_SOURCES: PlatformSource[] = ['wy', 'tx', 'kg', 'kw']

/**
 * 各平台在混排里的权重 = **这家出几首**（0 表示这次不要它）。
 *
 * 不用百分比而用「首数」：用户能直接对上「这一批里有几首 QQ 的」，
 * 调完立刻在条上的「N 首」和详情页里看到结果，不用脑内换算。
 */
export type RecoWeights = Partial<Record<PlatformSource, number>>

/** 默认四家各 8 首：和加权重之前完全一样，升级不会突然变味 */
export const DEFAULT_RECO_WEIGHTS: RecoWeights = {
  wy: MIX_PER, tx: MIX_PER, kg: MIX_PER, kw: MIX_PER,
}

export interface MixOptions {
  /**
   * 第几批。
   *
   * 0 = 平台自己给的原序（默认，和以前一致）；≥1 = 按这个种子洗牌后再取，
   * 于是「换一批」换的是**同样池子里的不同子集 + 不同顺序**，
   * 不会因为换一次就多打一轮网络（日推本身按天缓存着）。
   */
  seed?: number
  weights?: RecoWeights
}

/**
 * 最近一次用的参数。
 *
 * 详情页（`daily:mix`）是无参调用 `dailyMix()` 的——首页换到第 3 批再点进去，
 * 详情页必须看到**同一批**，否则「查看全部」和条上写的首数对不上。
 * 所以参数记在模块里，无参调用沿用上一次。
 */
let lastMix: Required<MixOptions> = { seed: 0, weights: DEFAULT_RECO_WEIGHTS }

/** 确定性伪随机（mulberry32）：同一个 seed 换到同一批，翻页回来也不会变 */
function mulberry32(a: number): () => number {
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 从池子里取 n 首：seed=0 走原序，否则先洗牌 */
function pickSeeded<T>(arr: T[], n: number, seed: number): T[] {
  if (n <= 0) return []
  if (seed === 0) return arr.slice(0, n)
  const out = [...arr]
  const rand = mulberry32(seed)
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    const tmp = out[i]
    out[i] = out[j]
    out[j] = tmp
  }
  return out.slice(0, n)
}

/**
 * 「今天听什么」—— 把各平台的**账号个性化推荐**混成一条。
 *
 * 为什么不按平台分开看：歌单广场里每家各有一张「每日推荐」卡，但那是
 * 「挑一个平台」的思路；用户真正的场景是「不知道听什么，随便给我点」，
 * 这时候让他先选平台、再挑歌，等于把问题推回去。
 *
 * 三条规矩：
 *   · 只用**真·个性化**的接口（wy/tx/kg 的账号日推）；酷我是榜单洗牌，
 *     也收进来，但它在各自卡片上写明来源，不在这里冒充「你的口味」；
 *   · 一家失败不影响别家（`catch → null`），全失败才报错；
 *   · 交错排序：第 1 首来自 A、第 2 首来自 B……避免前 8 首全是一个平台。
 *
 * 权重（`weights`）决定两件事：**这家出几首**，以及**每轮谁先出**
 * ——权重高的排在前面，于是第一屏就偏它。权重 0 的平台不但不出歌，
 * 连请求都不发。
 */
export async function dailyMix(opts: MixOptions = {}): Promise<PlaylistDetail> {
  /*
   * 先把落盘的「第几批」读回来。
   *
   * 详情页是无参调用 `dailyMix()` 的（`opts.seed` 为空 → 用 `lastMix.seed`）。
   * 不先恢复的话，重启后从详情页进来看到的是第 1 批，而用户上次挑的是第 3 批。
   */
  await ensureMixSeed()
  const seed = Math.max(0, Math.floor(opts.seed ?? lastMix.seed))
  const weights = opts.weights ?? lastMix.weights
  lastMix = { seed, weights }

  const wOf = (s: PlatformSource): number => {
    const v = weights[s]
    /*
     * 上限给到 32（四家 × 8）：滑块把「这一批 32 首」按比例分给各家，
     * 某一家被拖到十几首时不能在这里被悄悄砍回 8 首——那正好会破坏
     * 「拖完总数不变」。真正的约束在界面上：分给这一家多，别家就少。
     */
    return typeof v === 'number' ? Math.max(0, Math.min(MIX_CAP, Math.floor(v))) : MIX_PER
  }

  const srcs = MIX_SOURCES.filter(s => {
    if (wOf(s) <= 0) return false
    const api = apiFor(s)
    if (!api?.getDailyRecommend) return false
    return !!accountOf(s) || api.dailyWithoutLogin === true
  })
  if (!srcs.length) throw new Error('登录任意一个平台，就能看到按你口味推的歌')

  /*
   * 缓存键带「参与的平台 + 各自的账号 + 第几批 + 权重」：换号 / 多登一个平台 /
   * 换一批 / 改权重，混排内容都必须跟着变，否则会一直显示上一份。
   */
  const who = srcs.map(s => `${s}:${accountOf(s)?.userId || 'anon'}`).join(',')
  const wSig = srcs.map(s => `${s}${wOf(s)}`).join('')
  const key = `mix:${who}:${dayKey()}:${seed}:${wSig}`
  const hit = DAILY.get(key)
  if (hit) return hit.data

  const parts = await Promise.all(srcs.map(async s => {
    try {
      const d = await dailyRecommend(s)
      return { source: s, name: d.name, w: wOf(s), songs: pickSeeded(d.songs, wOf(s), seed) }
    } catch {
      /* 单家抽风（限流 / 未生成 / 没登录）就当它今天没推荐 */
      return null
    }
  }))
  const pools = parts.filter((x): x is { source: PlatformSource; name: string; w: number; songs: SearchSong[] } => !!x && x.songs.length > 0)
  if (!pools.length) throw new Error('今天各平台的推荐都取不到，稍后再试')

  /*
   * 交错取：一轮一首，直到每家都取完。
   *
   * 权重高的先出（`b.w - a.w`），这样「QQ 调到 8 首、酷我 2 首」时，
   * 前几首确实以 QQ 为主，而不是四家平均轮着来。
   */
  const ordered = [...pools].sort((a, b) => b.w - a.w)
  const songs: SearchSong[] = []
  const maxW = Math.max(...ordered.map(p => p.songs.length))
  for (let i = 0; i < maxW; i++) {
    for (const p of ordered) {
      const s = p.songs[i]
      if (s) songs.push(s)
    }
  }
  const data: PlaylistDetail = {
    id: 'daily:mix',
    // 混排没有单一来源，`source` 只是给类型一个落点；UI 不拿它去请求
    source: ordered[0].source,
    name: `为你推荐 · ${ordered.map(p => platformName(p.source)).join(' / ')}`,
    cover: songs[0]?.img,
    songCount: songs.length,
    songs,
    total: songs.length,
    hasMore: false,
  }
  DAILY.set(key, { day: dayKey(), data })
  return data
}

/**
 * 「第几批」的订阅者。
 *
 * 首页那条横卡和它的详情页（`daily:mix`）是**两块各自取数**的界面，但
 * 「现在是第几批」只能有一个答案：以前详情页里换一批，退回首页还是老那一批，
 * 再点进去又变成新的——两张脸对不上。所以换成一处改、两边跟着改。
 */
const MIX_SEED_SUBS = new Set<(seed: number) => void>()

/** 订阅「换一批」：返回退订函数。回调里直接拿新的 seed 去重取即可 */
export function subscribeMixSeed(fn: (seed: number) => void): () => void {
  MIX_SEED_SUBS.add(fn)
  return () => { MIX_SEED_SUBS.delete(fn) }
}

/* ------------------------------------------------------------------ */
/* 「第几批」落盘                                                       */
/* ------------------------------------------------------------------ */

/**
 * 恢复落盘批次的闸门：整个进程只做一次。
 *
 * 为什么要恢复：`lastMix` 是模块级变量，进程一死就没了。重启后 seed 回到 0，
 * 首页那条横卡又变回平台原序——用户反馈「我换了批，关掉应用再打开又变成
 * 原始推荐的了」。
 */
let mixSeedRestored: Promise<number> | null = null

/**
 * 恢复期间的令牌。
 *
 * 落盘读回来要花一帧（store 读盘）。这一帧里用户要是正好按了「换一批」，
 * 落盘的旧值就不能再盖回来——用户刚按的那次优先。
 */
let mixSeedToken = 0

/**
 * 把落盘的「第几批」读回来（幂等，全进程只做一次）。
 *
 * 读回来之后会**广播**给订阅方（首页横卡 + 详情页），两边立刻对齐；
 * 直接调 `dailyMix()`（详情页无参那条路）也会先等它，免得出现
 * 「首页是第 3 批、详情页却是第 1 批」。
 */
export async function ensureMixSeed(): Promise<number> {
  if (!mixSeedRestored) {
    mixSeedRestored = (async () => {
      const token = ++mixSeedToken
      let seed = 0
      try {
        const v = await settings.get<number>(KEYS.recoSeed)
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) seed = Math.floor(v)
      } catch {
        /* 读不到就当没换过批（退回平台原序） */
      }
      /* 期间用户自己换过一批：以用户刚按的那次为准，落盘的旧值作废 */
      if (token !== mixSeedToken) return lastMix.seed
      if (seed !== lastMix.seed) {
        lastMix = { ...lastMix, seed }
        for (const fn of MIX_SEED_SUBS) {
          try { fn(seed) } catch { /* 忽略 */ }
        }
      }
      return lastMix.seed
    })()
  }
  return mixSeedRestored
}

/**
 * 重新抽一批。
 *
 * 只是把 seed 往前推一格——日推池本身还是当天那 30 首（平台不会因为
 * 你刷新就换歌），但取哪些、什么顺序都变了，听感就是「新的一批」。
 *
 * 顺手广播出去：首页的横卡和详情页都在听，谁在场谁跟着重取。
 * 同时**落盘**：这一批是用户自己挑的，关掉 App 再打开还在这一批。
 */
export function nextMixSeed(): number {
  /* 用户自己决定了批次：作废可能还在飞的落盘恢复，别让旧值盖回来 */
  mixSeedToken++
  const seed = lastMix.seed + 1
  lastMix = { ...lastMix, seed }
  void settings.set(KEYS.recoSeed, seed).catch(() => {})
  for (const fn of MIX_SEED_SUBS) {
    /* 某个订阅方炸了不能连带别家不更新（比如详情页已经卸载又被通知） */
    try { fn(seed) } catch { /* 忽略 */ }
  }
  return seed
}

/* ------------------------------------------------------------------ */
/* 音质                                                                */
/* ------------------------------------------------------------------ */

const QUALITY_LABELS: Record<string, string> = {
  '128k': '标准',
  '192k': '较高',
  '320k': '高品质',
  flac: '无损',
  flac24bit: 'Hi-Res',
  hires: 'Hi-Res',
  atmos: '全景声',
  atmos_plus: '全景声+',
  master: '母带',
}

export const qualityLabel = (q: string): string => QUALITY_LABELS[q] ?? q

/**
 * 音质「层次」：用来判断某次降档**值不值得提醒用户**。
 * 0/1/2 是有损三档，3 是常规无损，4 是各种高码率（母带 / 全景声）。
 */
export function qualityTier(q: string): number {
  if (q === '128k') return 0
  if (q === '192k') return 1
  if (q === '320k') return 2
  if (q === 'flac' || q === 'flac24bit' || q === 'hires') return 3
  return 4
}

/**
 * 这次降档该不该说。
 *
 * 用户在设置里选了「母带」，绝大多数歌最高只到 Hi-Res——每一首都弹一句「已降到 Hi-Res」，
 * 提示就变成了噪音，用户反而觉得这软件一直在报问题。只在**实质听感会差**的时候说：
 * 无损掉成有损（flac → 320k/128k）、或者 320k 掉成 128k。母带 → Hi-Res 不打扰。
 */
export function qualityDropMatters(requested: string, got: string): boolean {
  const a = qualityTier(got)
  const b = qualityTier(requested)
  if (b <= a) return false
  return (b >= 3 && a <= 2) || (b === 2 && a === 0)
}

/**
 * 标题里写着「原唱 X」/「翻唱 X」，但歌手不是 X —— 这条音频是翻唱（或改编）版。
 *
 * 平台自己起的标题常常长这样：「晴天 (原唱 周杰伦)」，歌手栏却是「RyaVocal」。
 * 用户看到的是「名字说周杰伦、歌手说别人」，第一反应是「软件把歌放错了」。
 * 平台的标题我们改不了，但可以把「这是翻唱」这件事显式标出来，
 * 让人一眼知道：听到的是翻唱，不是原唱那一版。
 */
export function coverInfo(title: string, artist: string): { original: string } | null {
  const m =
    title.match(/[（(\[【]\s*(?:原唱|原曲)\s*[:：]?\s*([^)）\]】]+)[)）\]】]/i) ??
    title.match(/(?:翻唱|cover(?:ed)?\s*(?:by|from)?)\s*[:：]?\s*([^)）\]】]+)$/i)
  const original = m?.[1]?.trim()
  if (!original) return null
  const a = normText(artist)
  const o = normText(original)
  if (!a || !o) return null
  // 歌手本身就是「原唱」本人（或名字互相包含）时不算翻唱
  if (a.includes(o) || o.includes(a)) return null
  return { original }
}

/** 音质档位（低 → 高）。UI 的下拉按这个顺序排，音源没声明的档位置灰。 */
export const QUALITY_CHOICES = [
  '128k', '192k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master',
]

/**
 * 菜单里该出现哪些档位。
 *
 * 用户的原话是「有的歌曲没有这些音质，但还是会显示这些音质但是又切换不过去」，
 * 所以这里的取舍是**不显示**而不是置灰：一个点不动的选项对用户没有信息量，
 * 只会让人以为「这软件坏了」。只有一种情况退回全档位——音源还没装载完
 * （`available` 为空），那时置灰反而能说明「还没就绪」。
 */
export function qualityChoicesFor(available: string[]): string[] {
  const list = QUALITY_CHOICES.filter(q => available.includes(q))
  return list.length ? list : QUALITY_CHOICES
}

export async function getPreferredQuality(): Promise<string> {
  return (await settings.get<string>(KEYS.onlineQuality)) ?? '320k'
}

export async function setPreferredQuality(q: string): Promise<void> {
  await settings.set(KEYS.onlineQuality, q)
}

/**
 * 当前曲目真正可选的档位 = 平台说「这首歌有」∩ 音源说「我能取」。
 *
 * 之前直接用 `sourceManager.qualitysFor(platform)` —— 那是**平台级**声明：
 * 音源支持无损，菜单里就永远有无损，可绝大多数歌根本没有无损文件，
 * 点了必然失败（或者在降级链里悄悄退回 320k，用户看到的是「切了没变化」）。
 *
 * 交集为空时退回音源声明而不是给空菜单：宁可让用户试一次并且失败得明白，
 * 也不要让音质下拉变成一片空白。
 */
/**
 * 每首歌「曾经声明过的档位」，只增不减，只在本次会话内有效。
 *
 * 菜单以前只看 `effectiveSong(track.id).qualities`——也就是**最近一次取链命中的
 * 那条搜索结果**。这份声明会随取链路径变：按标准档取链时，命中的结果可能没有
 * `HQFileHash` / `SQFileHash` 这些字段，`qualities` 直接变成 undefined 或只剩
 * 128k，菜单立刻从「母带 + 标准」缩成「标准」，之后再也切不回母带
 * （2026-12-03 实测：`q=master` 成功过，改选标准后菜单只剩标准）。
 *
 * 一次说没有，不代表这首歌真没有——接口降级、风控、不同通道返回的字段集都不一样。
 * 所以按曲目累积并集。不落盘：重启后按当时拿到的声明重算，避免旧记忆把菜单
 * 撑成一堆点不动的选项。
 */
const qualityMemory = new Map<string, Set<string>>()

/** 菜单结果的日志去重表：同一首的菜单没变化就不重复打 */
const lastQualLog = new Map<string, string>()

function rememberQualities(trackId: string, qs: readonly string[] | undefined | null) {
  if (!qs?.length) return
  let s = qualityMemory.get(trackId)
  if (!s) {
    /* 只是上限保护，不是 LRU：Map 按插入序迭代，删最早那批就够 */
    if (qualityMemory.size >= 500) {
      let n = qualityMemory.size - 500 + 1
      for (const k of qualityMemory.keys()) {
        qualityMemory.delete(k)
        if (--n <= 0) break
      }
    }
    s = new Set()
    qualityMemory.set(trackId, s)
  }
  for (const q of qs) s.add(q)
}

/**
 * 记一笔「这首歌**实际取到过**这个档位」。
 *
 * 平台声明经常缺档（酷狗那批 `own=[128k]`，实际 320k/flac 照样能取），
 * 而脚本声明又普遍虚高（写满 9 档）。两者都不可全信，取链成功才是硬证据：
 * 它证明这条链路真的走通了。记进来之后，用户下次打开菜单看到的就是
 * 自己**用过、能用**的档位，而不是一堆猜测出来的选项。
 */
export function noteQualityWorks(trackId: string, q: string | null | undefined) {
  if (!q) return
  rememberQualities(trackId, [q])
}

export function usableQualities(track: LocalTrack | null | undefined): string[] {  if (!track || !isOnlineTrack(track)) return []
  // 兜底换过平台的话，档位要按**真正出链的那个平台**算，否则菜单里还是原来平台的档位。
  // 但**不能只按它算**——兜底平台往往只声明标准档，取并集前的行为就是
  // 「切一次标准，高音质选项整个消失」（2026-11-21 实测）。原平台与兜底平台
  // 的声明档位取并集；用户想切回高音质时 changeQuality 会清掉兜底记录回原平台重取。
  const song = effectiveSong(track.id)
  if (!song) return []
  const origin = registry.get(track.id)
  const substituted = !!origin && origin !== song
  const declared = new Set(sourceManager.qualitysFor(song.source))
  if (substituted) for (const q of sourceManager.qualitysFor(origin.source)) declared.add(q)
  let own = song.qualities
  if (substituted && origin.qualities?.length) {
    own = Array.from(new Set([...(own ?? []), ...origin.qualities]))
  }

  /* 这一次平台说了什么，先记账（见 qualityMemory 的注释） */
  rememberQualities(track.id, own)
  const mem = qualityMemory.get(track.id)

  /*
   * 一个 ready 音源都没有时也不要返回空数组。
   *
   * `qualityChoicesFor([])` 的语义是「还没就绪」→ 返回**全部 9 档**，
   * 于是音源没装好的那几秒里菜单会给出母带 / 全景声，点了必然失败。
   * 给标准档更诚实：至少是降级链的终点，点了会明确报「没有音源」。
   */
  if (!declared.size) return ['128k']

  /*
   * 以**平台声明**为准，音源声明只在平台什么都没说时兜底。
   *
   * 这里以前取的是交集 `own ∩ declared`。交集看着严谨，实际被脚本的声明质量
   * 拖死：`supports[平台].qualitys` 是脚本作者手写的，很多只写 `['128k']`
   * （或者只写自己常测的那一档）。一算交集，菜单永远只剩「标准」——用户
   * 既点不到 320k/flac，连取链请求也一路按 128k 走。
   * 2026-12-03「音质都只会显示标准音质」就是这条路：日志里整轮没有一次
   * 320k/flac 的痕迹，只有 `pick ... q=128k`。
   *
   * 平台声明反过来很少缺档：服务端真有这一档才在搜索结果里给
   * `HQFileHash` / `FORMATS` 这些字段。代价是偶发「菜单里有、点了取不到」，
   * 而那条路本来就有降级链（`qualitiesToTry` 逐级往下）+ 一句
   * 「找不到这个音质的音乐」，比「所有歌都只有标准」轻得多。
   */
  const cand = new Set<string>(own ?? [])
  if (mem) for (const q of mem) cand.add(q)
  /*
   * **不把脚本声明的档位补进菜单**（2026-12-04 撤销前一天加的那条）。
   *
   * `supports[平台].qualitys` 是脚本作者手写的全集，和「这首歌有没有母带」无关。
   * batch8 日志里酷狗这批歌全是 `own=[128k]`、`decl=[128k,…,master]`，补完菜单
   * 从 1 档变成 9 档；用户选了「母带」→ 取链取不到 → 整首被跳过。
   * 用户原话：「我选了母带，然后音乐一首都加载不出来，直接就跳了」。
   *
   * 菜单只列**平台报过、或实际取到过**的档位（后者见 noteQualityWorks）。
   * 想试更高音质就在设置里选，取链的降级链会自动落到能取的那一档，
   * 而不是先在菜单里给一堆点不动的选项。
   */
  if (!cand.size) return ['128k']
  /* 标准档永远留着：它是降级链的终点，任何歌都能落回这一档 */
  cand.add('128k')
  const out = QUALITY_CHOICES.filter(q => cand.has(q))
  /*
   * 一条菜单结果的取证日志（只在结果变化时打一次）。
   * 「母带选项忽然没了」这类问题必须能分清是平台这次没报（own 少）、
   * 脚本没声明（decl 少），还是被兜底平台顶掉了（substituted）。
   */
  const sig = `${own?.join(',') || '-'}|${[...declared].join(',')}|${out.join(',')}`
  if (lastQualLog.get(track.id) !== sig) {
    lastQualLog.set(track.id, sig)
    void bridge.trace(
      `quals "${track.title ?? ''}" own=[${own?.join(',') || ''}]`
      + ` decl=[${[...declared].join(',')}] out=[${out.join(',')}]${substituted ? ' sub=1' : ''}`,
    )
  }
  return out
}

/* ------------------------------------------------------------------ */
/* 取播放链接                                                          */
/* ------------------------------------------------------------------ */

export interface ResolvedPlay {
  /** 记录这条直链的实际曲目。直链复用和后台预取时，换源表可能已经改变。 */
  lyricSong?: SearchSong
  url: string
  /** 实际出链的音源 id（换源时排除用） */
  sourceId: string
  quality: string
  qualityLabel: string
  sourceName: string
  /** 实际出链的平台（可能不是用户搜索时那个——跨平台兜底会换） */
  platform: PlatformSource
  platformName: string
  /** 用户/设置要求的音质（和 `quality` 不同说明降档了） */
  requestedQuality: string
  /** true = 换平台了 */
  switched: boolean
  /**
   * true = 这一轮**刚刚**决定了平台（不是复用上次兜底、也不是命中直链缓存）。
   * UI 只对「刚发生」的换平台/降档弹一句提示，重播同一首不再重复打扰。
   */
  fresh: boolean
  /** 这首音频的预期秒数（换平台后可能和原曲目不同，进度条要用它） */
  duration: number
  /** 兜底匹配到的歌名（换平台且标题有差异时给 UI 说明用） */
  matchedName?: string
  /**
   * 兜底匹配到那条音频的歌手。
   *
   * 为什么必须带回来：用户在 A 平台点的可能是「某首歌」，兜底到 B 平台找到的可能是
   * **另一个人的版本**（翻唱 / 重制）。这时界面上继续显示 A 平台的歌手，就等于
   * 「歌手和实际在放的音频不是同一个人」——用户的原话。有了这个字段，界面就能
   * 在歌手不一致时显示**真正在唱的人**，而不是原来的元数据。
   */
  matchedSinger?: string
  /**
   * true = 这条地址**没通过落地校验**（严格路径全灭之后的兜底）。
   *
   * 取链时探测超时、时长差十几秒这类「软失败」会走到这里。能播的概率很高
   * （地址是音源正常出链的），但也有可能是错歌。UI 上要让用户看得见，
   * 否则「为什么这首听起来有点不对劲」会变成一个查不出来的谜。
   */
  unverified?: boolean
}

/* ------------------------------------------------------------------ */
/* 直链缓存                                                            */
/* ------------------------------------------------------------------ */

/**
 * 直链缓存：同一首歌 + 同一档音质，20 分钟内复用上一次的直链。
 *
 * 两件事一起解决：
 *   1. 「播放能出声、点下载却说取不到地址」——下载走的就是这里，
 *      复用播放刚拿到的直链，成功率自然和播放一致；
 *      音源接口有的一次性签名、有的按分钟限流，重取一遍反而更容易失败。
 *   2. 切歌回来 / 重播同一首不用再走一遍「脚本 → 平台 → 探活」。
 *
 * 直链本身有有效期，所以 TTL 取得保守（20 分钟），过期就当没有。
 */
const URL_TTL = 20 * 60 * 1000
const urlCache = new Map<string, ResolvedPlay & { at: number }>()

/** 原生自行接歌时，只用实际播放的 URL 对应的音源信息。 */
export function resolvedSource(trackId: string, url: string) {
  for (const [key, item] of urlCache) {
    if (key.startsWith(trackId + '|') && item.url === url) return item
  }
  return null
}
const urlKeyOf = (trackId: string, quality: string) => `${trackId}|${quality}`

/** 「换源」要的是**另一个**音源，不能命中缓存；跳过平台时更不能（缓存里就是那段试听） */
const canReuse = (opts: { exclude?: string[]; sourceId?: string; skipPlatform?: PlatformSource }) =>
  !opts.exclude?.length && !opts.sourceId && !opts.skipPlatform

export function forgetResolved(trackId: string) {
  for (const k of [...urlCache.keys()]) {
    if (k.startsWith(trackId + '|')) urlCache.delete(k)
  }
}

/* ------------------------------------------------------------------ */
/* 跨平台找同一首歌                                                     */
/* ------------------------------------------------------------------ */

/** 兜底顺序：酷狗 / 酷我 的第三方接口最稳，其次网易云，然后 QQ、咪咕 */
const FALLBACK_ORDER: PlatformSource[] = ['kg', 'kw', 'wy', 'tx', 'mg']

/**
 * 匹配及格线。低于它就是「同名不同歌」，宁可不播也不给用户放错。
 *
 * 2026-11 从 62 提到 68。真正起作用的不是这个数字（见 `scoreMatch` 的歌手权重），
 * 而是「门槛 + 歌手必须对上」两条一起：光靠歌名拼分数再也凑不到及格线。
 */
const MATCH_MIN = 68

/**
 * 「可以抢跑」的分数。
 *
 * 兜底泳道在 [HEDGE_MS] 就起跑，是为了「本平台卡住时别让用户干等」。但它有个
 * 副作用（2026-11 用户报「原版放出 DJ 版」）：本平台只是**慢**、还没失败，
 * 兜底就已经从别的平台搜到一条歌名相似、歌手对不上的版本抢先返回了。
 *
 * 所以分档：歌名精确 + 歌手命中 + 时长对得上（≈118 分）这种「几乎肯定是同一首歌」
 * 的候选可以抢跑；其余（74、80 这类靠歌名拼出来的）**必须等主泳道真的失败**。
 */
const EARLY_MIN = 100

/** 归一化：去括号内容（Live / Remix / 伴奏）、去 feat、去标点空格，全部小写 */
const normText = (s: string): string =>
  (s || '')
    .toLowerCase()
    .replace(/[（(【\[][^）)】\]]*[）)】\]]/g, '')
    .replace(/\b(feat|ft)\.?\s.*$/, '')
    .replace(/[\s·・\-_—–/\\.,'"，。、！？:：;；|]+/g, '')

/** 二元组重合率（0~1）。中文按字比很容易「差一个字就完全不同」，二元组稳得多 */
function bigramScore(a: string, b: string): number {
  if (!a || !b) return 0
  if (a === b) return 1
  const grams = (s: string) => {
    const out = new Set<string>()
    if (s.length === 1) out.add(s)
    for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2))
    return out
  }
  const A = grams(a)
  const B = grams(b)
  let hit = 0
  for (const g of A) if (B.has(g)) hit++
  return hit / Math.max(1, Math.min(A.size, B.size))
}

/** 这些字眼说明「不是同一首歌的人声版」，翻出来放给用户等于放错了 */
const INSTRUMENTAL = /伴奏|纯音乐|纯享|消音|instrumental|off\s?vocal|karaoke/i

/**
 * 给「另一个平台的搜索结果」打分。
 *
 * 三件事各有权重：歌名（主）、歌手（次）、时长（交叉验证）。
 * 时长是防「同名不同歌」的关键——翻唱、钢琴版、串烧的标题可能一模一样，
 * 但时长差几十秒，那就不该被当成同一首。
 */
function scoreMatch(
  target: { name: string; singer: string[]; interval: number },
  cand: SearchSong,
): number {
  const tn = normText(target.name)
  const cn = normText(cand.name)
  const title = bigramScore(tn, cn)
  let s = title * 60
  if (tn && tn === cn) s += 15

  const tArts = target.singer.map(normText).filter(Boolean)
  const cArts = cand.singer.map(normText).filter(Boolean)
  const artistHit = tArts.some(a => cArts.some(b => a === b || b.includes(a) || a.includes(b)))
  /*
   * 歌手对不上 = 基本不是同一首（2026-11 加重）。
   *
   * 以前只扣 8 分，等于没有：中文歌名的 bigram 分普遍很高，「歌名完全一致」
   * 就有 75+15=90，扣 8 之后 82 照样过线——于是用户点原版，播出来的是别人翻唱。
   * 跨平台兜底是我们自己发明的路径（洛雪不做这件事，它按 id 取链），
   * 这条路要自己守住「同一个人唱的」这条底线。
   *
   * 两种不判的情况：
   *   · 候选没写歌手（大量冷门文件）→ 无从比较，不加不减；
   *   · 歌手名字互相包含（「周杰伦」vs「周杰伦/Jay Chou」）→ 上面已经算命中。
   */
  const bothHaveArtist = tArts.length > 0 && cArts.length > 0
  if (artistHit) s += 28
  else if (bothHaveArtist) s -= 40

  if (target.interval > 0 && cand.interval > 0) {
    const d = Math.abs(cand.interval - target.interval)
    if (d <= 3) s += 15
    else if (d <= 8) s += 6
    else if (d > 30) s -= 22
  }
  // 伴奏 / 纯音乐：宁可这首不播，也不能把伴奏当原曲放出来
  if (INSTRUMENTAL.test(cand.name)) s -= 45
  /*
   * 版本对不上就重罚，判据与出链校验**同一套**（`versionMismatch`）。
   *
   * 兜底搜索是「按歌名找另一家」，而「寂寞才说爱」和「寂寞才说爱 (DJ版)」
   * 在四家平台上都同时存在、时长还常常只差几秒——光看歌名和时长，DJ 版
   * 完全可能拿最高分。用户点的明明是原版，耳机里却是咚鼓，歌词自然全错。
   *
   * 扣分幅度必须**大过满分**（歌名 75 + 歌手 28 + 时长 15 ≈ 118，及格线 68）。
   * 以前按 -45 算过：DJ 版靠「歌名完全一致 + 歌手一致 + 时长接近」能拿 73，
   * 照样过线被选中——等于没拦。现在落到 48，稳稳出局。
   */
  if (versionMismatch(cand.name, target.name)) s -= 70
  return s
}

interface CrossHit {
  platform: PlatformSource
  matched: SearchSong
  score: number
  url: string
  sourceId: string
  sourceName: string
  quality: string
}

interface CrossFail {
  errors: string[]
}

/** 按候选歌曲自己的档位起步。只报一档可能是平台漏报，此时仍允许脚本尝试。 */
function startingQuality(song: SearchSong, requested: string): string {
  const available = song.qualities
  if (!available?.length || available.includes(requested)) return requested
  if (available.length === 1 && sourceManager.qualitysFor(song.source).includes(requested)) return requested
  const ceiling = QUALITY_CHOICES.indexOf(requested)
  for (let i = ceiling; i >= 0; i--) {
    if (available.includes(QUALITY_CHOICES[i])) return QUALITY_CHOICES[i]
  }
  return requested
}

const shortErr = (e: unknown) => {
  const s = e instanceof Error ? e.message : String(e)
  return s.length > 22 ? s.slice(0, 22) + '…' : s
}

/**
 * 排障开关：`<html data-debug-skip-own="1">` 时跳过「本平台」这一级，直接走跨平台兜底。
 *
 * 存在的理由：跨平台兜底只有在**原平台真的挂了**时才走，而平时很难人为制造这种状态
 * （第三方音源大部分时候是好的），这条路径就永远测不到、坏在哪也不知道。
 * 打开它以后，任何在线曲目都直接从别的平台找同一首歌，用 CDP 就能量到真实结果。
 *
 * 为什么读 DOM 属性而不是 localStorage：这个 WebView 里 localStorage 是**内存级**的
 * （setItem 之后 `length` 仍是 0，刷新就没了），CDP 里设的值模块读不到。
 * 属性挂在 documentElement 上，两条路径看到的是同一个 DOM，最可靠。
 */
const skipOwnPlatform = (): boolean => {
  try {
    return document.documentElement.dataset.debugSkipOwn === '1'
  } catch {
    return false
  }
}

/** 从 `online:kg:xxx` 里取平台 */
function platformOfTrackId(id: string): PlatformSource | null {
  const m = /^online:([a-z]+):/.exec(id)
  return (m?.[1] as PlatformSource) ?? null
}

/**
 * 注册表里没有这首歌时，用 track 上的歌名 / 歌手重新搜一条回来。
 *
 * 为什么需要它：队列落盘只存 id + 展示字段，真正的「搜索信息」（平台原始
 * 数据 `raw`）在注册表里。注册表是**最近 300 条**的滚动窗口，隔几天再打开，
 * 队列里的老歌早被新搜索挤掉了 —— 旧代码直接抛「这首歌的搜索信息已过期，
 * 请重新搜一次」，用户看到的是「每次打开都提示音源问题」，可去歌单里点
 * 同一首又能播（那边刚搜过、注册表里有）。歌名歌手都还在 track 上，
 * 重搜一次就好，搜到的写回注册表，下次冷启动直接命中。
 *
 * 先搜原平台（hash 最准、时长一致），再按兜底顺序换别家。
 */
/** 同一组「歌名 + 歌手」的搜索只发一次（连点切歌时 6 次查找会变成 1 次） */
const findJobs = new Map<string, Promise<SearchSong | null>>()

async function findSongByTrack(track: LocalTrack, bail?: () => void): Promise<SearchSong | null> {
  const name = (track.title || '').trim()
  if (!name) return null
  const singers = (track.artist || '').split(/\s*[/、]\s*/).map(s => s.trim()).filter(Boolean)
  /*
   * 带 `bail` 的那条路（播放取链）**不进去重表**。
   *
   * 去重是为了「补封面的 effect 重跑时别重复发同一个请求」，那一类不会被取消。
   * 而播放这条路会被下一首顶掉、中途作废——把作废结果喂给另一个等同一首歌的调用方，
   * 就成了「明明能搜到，却跟着一起报过期」。宁可多发一次搜索，也不串味。
   */
  if (bail) return searchTrackByKeyword(name, singers, track, 5_000, bail)
  const key = `${name}|${singers.join('/')}|${platformOfTrackId(track.id) ?? ''}`
  const running = findJobs.get(key)
  if (running) return running
  const job = searchTrackByKeyword(name, singers, track, 5_000)
  findJobs.set(key, job)
  try {
    return await job
  } finally {
    findJobs.delete(key)
  }
}

/**
 * 真的去搜：逐平台问，挑分最高的那条。
 *
 * `timeoutMs` 分两轮用：第一轮 5 秒（正常的搜索一秒内就回来了）；
 * 一家都没**答上话**（全是被超时/网络错误打回来的）时再来一轮 8 秒。
 *
 * 为什么要分：连点「下一首」会一次并发几十个请求，原生的命令线程池排队排满之后，
 * 请求根本发不出去，5 秒超时一到就被判成「没搜到」——用户看到的是
 * 「这首歌的搜索信息已过期，请重新搜一次」，其实歌好好的，只是没排上队。
 * 没有一家给出**有效回答**时重试一次，就能把「排队超时」和「真的没有这首歌」分开。
 */
async function searchTrackByKeyword(
  name: string,
  singers: string[],
  track: LocalTrack,
  timeoutMs: number,
  bail?: () => void,
): Promise<SearchSong | null> {
  /*
   * 搜索词：原文优先，实在搜不到再退到「去掉括号后缀的核心歌名」。
   * 队列里那些 `寂寞才说爱 (Live)` / `花海 (DJ 阿若版)` 用原文去平台搜，
   * 常常一条都搜不回来（括号被当字面量），退一步就全都有了。
   */
  const head = `${name} ${singers[0] ?? ''}`.trim()
  const bare = bareTitle(name)
  const keywords = bare && bare !== name ? [head, `${bare} ${singers[0] ?? ''}`.trim()] : [head]
  const target = { name, singer: singers, interval: track.duration || 0 }
  const own = platformOfTrackId(track.id)
  const order: PlatformSource[] = own
    ? [own, ...FALLBACK_ORDER.filter(p => p !== own)]
    : [...FALLBACK_ORDER]

  /** 有几家真的回了话（哪怕回的是空列表）。一家都没有 = 请求根本没跑完 */
  let answered = 0
  for (const p of order) {
    /* 头一家就没答上来、而用户已经切走了：剩下三家更没必要问（每问一家就占一个槽） */
    bail?.()
    if (!apiFor(p)?.supportsSearch) continue
    try {
      const hit = await searchOne(p, target, keywords, bail ?? (() => {}), timeoutMs)
      answered++
      if (hit) return hit.song
    } catch (e) {
      /* 被下一首顶掉：原样往上抛，别当成「这个平台没有」 */
      if (e instanceof StaleResolve) throw e
      /* 这个平台问不出来就换下一个 */
    }
  }
  if (answered === 0 && timeoutMs < 8_000) {
    return searchTrackByKeyword(name, singers, track, 8_000, bail)
  }
  return null
}

/**
 * 在一个平台上搜这首歌，返回**分数最高且过门槛**的那条。
 *
 * `keywords` 可以有多个：先原文，再（可选）去掉括号后缀的核心歌名。
 *
 * 为什么要退一步再搜：平台搜索把括号当字面量。「寂寞才说爱 (Live) 刘可」
 * 在很多平台一条都搜不出来，而「寂寞才说爱 刘可」有几十条。
 * 放宽搜索词**不会**放错版——版本由 `scoreMatch` 里的 versionMismatch 扣 70 分把关，
 * 只是让「本来能搜到」的歌不再白失败一次。
 */
async function searchOne(
  p: PlatformSource,
  target: { name: string; singer: string[]; interval: number },
  keywords: string[],
  bail: () => void,
  timeoutMs = 3_000,
): Promise<{ song: SearchSong; score: number } | null> {
  const api = apiFor(p)
  if (!api?.supportsSearch) return null
  for (const kw of keywords) {
    bail()
    try {
      const res = await withTimeout(api.search(kw, 1, 8), timeoutMs, '搜索超时')
      let best: SearchSong | null = null
      let bestScore = 0
      for (const c of res.list) {
        const sc = scoreMatch(target, c)
        if (sc > bestScore) { bestScore = sc; best = c }
      }
      if (best && bestScore >= MATCH_MIN) return { song: best, score: bestScore }
    } catch (e) {
      /*
       * 网络层失败：**不再试下一个关键词**。
       *
       * 第二个关键词是给「搜到了但没有一条够分」准备的（平台把括号当字面量，
       * 所以搜不到东西）；网络超时说明这家现在根本不通，再搜一遍只是再等一次超时
       * ——而兜底是并行等所有平台，那一次多余的等待会直接加到用户身上。
       */
      throw e
    }
  }
  return null
}
async function searchElsewhere(
  song: SearchSong,
  quality: string,
  skip: Set<PlatformSource>,
  bail: () => void,
): Promise<CrossHit | CrossFail> {
  const deadline = Date.now() + 7_000
  const target = { name: song.name, singer: song.singer, interval: song.interval }
  const head = `${song.name} ${song.singer[0] ?? ''}`.trim()
  const bare = bareTitle(song.name)
  const keywords = bare && bare !== song.name
    ? [head, `${bare} ${song.singer[0] ?? ''}`.trim()]
    : [head]

  const candidates = FALLBACK_ORDER.filter(p => {
    if (skip.has(p)) return false
    const api = apiFor(p)
    if (!api?.supportsSearch) return false
    // 没有「能出这个平台链接」的音源脚本，搜到了也播不了 —— 别浪费一次搜索
    return sourceManager.getReadySourcesFor(p).length > 0
  })
  if (!candidates.length) return { errors: ['没有可兜底的平台'] }

  /*
   * 先把所有平台的**搜索结果**收齐，按分数排序，再从最高的往下取链。
   *
   * 以前是「搜到就取链、哪条链接先出来用哪条」（`Promise.any`）。歌名相似度
   * 普遍偏高（两个字的歌名 bigram 很容易 0.8+，中文短歌名更是经常 1.0），
   * 先到的那条常常是 82 分的翻唱，而 118 分的原版后到、被 `settled` 直接丢掉。
   * 用户听到的「原版放成 DJ 版 / 翻唱」有一半来自这里。
   *
   * 兜底本来就是慢路径（本平台已经失败才会走到这一步），多等一次搜索的钱必须花。
   */
  const settled = await Promise.allSettled(
    candidates.map(p => searchOne(p, target, keywords, bail)),
  )
  bail()

  const errors: string[] = []
  const hits: Array<{ platform: PlatformSource; song: SearchSong; score: number }> = []
  for (let i = 0; i < settled.length; i++) {
    const r = settled[i]
    const p = candidates[i]
    if (r.status === 'fulfilled') {
      if (r.value) hits.push({ platform: p, ...r.value })
      else errors.push(`${PLATFORM_NAMES[p]}没有同名版本`)
    } else {
      /* 被下一首顶掉：原样往上抛，别拼成一句假失败 */
      if (r.reason instanceof StaleResolve) throw new StaleResolve()
      errors.push(`${PLATFORM_NAMES[p]}${shortErr(r.reason)}`)
    }
  }

  /* 同分按平台顺序启动。首选慢时允许第二家并行，低分结果等高分候选失败再用。 */
  hits.sort((a, b) => b.score - a.score)
  const top = hits.slice(0, 3)
  type Attempt = { index: number; hit?: CrossHit }
  const pending = new Map<number, Promise<Attempt>>()
  let next = 0
  let best: CrossHit | undefined
  const fetchHit = async (index: number, budgetMs: number): Promise<Attempt> => {
    const h = top[index]
    try {
      const r = await sourceManager.getMusicUrl(h.platform, h.song.raw, startingQuality(h.song, quality), {
        expectDuration: h.song.interval || song.interval || 0,
        expectTitle: h.song.name,
        budgetMs,
        bail: () => {
          bail()
          if (best && best.score >= h.score) throw new LaneSkipped()
        },
      })
      return { index, hit: { platform: h.platform, matched: h.song, score: h.score, ...r } }
    } catch (e) {
      errors.unshift(`${PLATFORM_NAMES[h.platform]}${shortErr(e)}`)
      return { index }
    }
  }

  // 搜索和取链共用 7 秒。把剩余时间传到音源层，避免外层已超时，内层还在换平台。
  while (pending.size || next < top.length) {
    bail()
    const left = deadline - Date.now()
    if (left <= 0) break
    if (!best && next < top.length && pending.size < 2) {
      pending.set(next, fetchHit(next, Math.min(left, 5_000)))
      next++
    }
    const waits: Array<Promise<Attempt | void>> = [...pending.values()]
    if (!best && next < top.length && pending.size < 2) waits.push(sleep(Math.min(600, left / 3)))
    const done = await Promise.race(waits)
    bail()
    if (!done) continue
    pending.delete(done.index)
    if (done.hit && (!best || done.hit.score > best.score)) best = done.hit
    const score = best?.score
    if (score !== undefined && ![...pending.keys()].some(i => top[i].score > score)) break
  }
  if (best) return best
  if (top.length && Date.now() >= deadline) return { errors: ['兜底平台取播放地址超时'] }
  const merged = [...new Set(errors)]
  return { errors: merged.length ? merged : ['取链失败'] }
}

/* ------------------------------------------------------------------ */
/* 取播放链接                                                          */
/* ------------------------------------------------------------------ */

/**
 * 「兜底泳道」延迟起跑的时长。
 *
 * 本平台正常时一次取链 150~600ms，所以跑得顺的歌根本不会发出跨平台搜索；
 * 一旦本平台卡住（音源在慢慢超时），兜底在 700ms 就上场抢，用户最多等到
 * 「700ms + 一次搜索 + 一次取链」，而不是「本平台全部失败之后」。
 */
const HEDGE_MS = 700

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

/** 已经有别的泳道赢了，这条泳道静默退出（不算失败，不进错误提示） */
class LaneSkipped extends Error {
  constructor() {
    super('')
    this.name = 'LaneSkipped'
  }
}

/**
 * 这一轮取链已经没人要了（用户又切了一首）。
 *
 * **不给用户看**：调用方本来就按「票号」丢弃旧结果（`PlayerProvider` 的 `onlineSeq`），
 * 这个错误只负责一件事 —— 让旧的那一轮在下一个 await 边界**停止继续发请求**。
 *
 * 为什么必须停：连点 5 次「下一首」，5 轮取链一起跑，每轮都要「注册表重搜 → 本平台取链 →
 * 跨平台搜索」。原生那边的 HTTP 线程池是个有限队列（见 Bridge 的 `pool`），旧轮次排进去
 * 之后，**最新那一首的请求只能排在最后**，5 秒超时一到就被判成「搜索信息已过期」。
 * 用户看到的就是「快速切歌会播放失败」，而歌其实一点问题都没有。
 */
export class StaleResolve extends Error {
  constructor() {
    super('')
    this.name = 'StaleResolve'
  }
}

/** 失败原因里「网的问题」的长相 */
const NETISH = /超时|timeout|resolve host|无法连接|连接被|网络|断开|EAI_AGAIN|ENOTFOUND/i

/**
 * 这次取链失败，是不是「网没了」而不是「歌没了」。
 *
 * 2026-12-27 华为日志：应用在后台被系统（Doze / 省电冻结）掐了网之后，所有平台都是
 * 0~4ms 瞬间 DNS 失败——「酷狗Unable to resolve host…；酷我Unable to resolve host…」，
 * 或者清一色「酷狗搜索超时；酷我搜索超时」。这种失败**换源、跳歌都没用**：网一回来
 * 同一首立刻能放（日志里「演员」一回到前台命中缓存就出声了）。
 *
 * 为什么不能只看 `humanizeResolveFail` 那句结论：它只有「所有原因都是网的问题」时
 * 才会写成「网络不稳…」，而真实失败里常混着一条平台自己的结论（「这首歌需要会员
 * 才能听」「暂时取不到播放地址，稍后再试」），于是被当成「这首废了」直接跳歌。
 * 这里直接看原文里的网络特征，不依赖那句结论。
 */
export function isNetworkFailure(msg: string): boolean {
  if (!msg) return false
  if (/网络不稳|恢复后会自动重试/.test(msg)) return true
  if (/Unable to resolve host|No address associated|Failed to connect|EAI_AGAIN|ENOTFOUND|ENETUNREACH|UnknownHost/i.test(msg)) return true
  /* 多家平台同时超时 = 网断了 / 被挂起，而不是某一家抽风 */
  return (msg.match(/超时|timeout|timed out/gi) || []).length >= 2
}

/**
 * 把泳道失败凑成**一句人话**。
 *
 * 原文是「各平台都没有可用音源（酷狗搜索超时；酷我搜索超时；网易云没有同名版本）」——
 * 信息量低，却很像软件坏了。用户 2026-11 说的「失败率比洛雪高」，一部分观感就来自
 * 提示的形式：失败本来难免，但提示不该长得像报错堆栈。
 *
 * 单条原因时直接用（音源那边的 `NoPlayableSourceError.brief` 已经是人话结论）；
 * 只有「所有原因都指向同一件事」时才归并，别把「音源脚本崩了」说成「网络不好」——
 * 那种情况用户照着原因去查才有用。
 */
function humanizeResolveFail(reasons: string[]): string {
  const uniq = [...new Set(reasons.filter(Boolean))]
  if (!uniq.length) return '这首歌暂时没有可用音源'
  if (uniq.length === 1) return uniq[0]
  if (uniq.every(r => NETISH.test(r))) return '网络不稳，暂时取不到这首歌的音源（恢复后会自动重试）'
  return `暂时取不到这首歌的音源（${uniq.slice(0, 2).join('；')}）`
}

/** 一条泳道跑出来的赢家 */
type LaneWin =
  | {
    kind: 'own' | 'known'
    r: { url: string; sourceId: string; sourceName: string; quality: string }
    platform: PlatformSource
    dur: number
  }
  | { kind: 'alt'; hit: CrossHit; platform: PlatformSource; dur: number }

/**
 * 拿这首歌的搜索信息；注册表里没有就按歌名/歌手重搜一次并**按队列 id 写回**。
 *
 * 注册表只保留最近 [REG_KEEP] 条，队列里的老歌会被挤出去。取链和取歌词都需要这份
 * 信息（歌词要 `songmid`），所以两条路都要过这一关——以前只有取链做了兜底，
 * 结果「歌能响但歌词是空的」，而且冷启动必现。
 *
 * **评论面板也要走这里**（2026-12-18 实锤）：用户洛雪歌单里的歌大都是几天前
 * 导入的，早被后续搜索/播放活动挤出注册表——歌能响（播放路径过 ensureSong），
 * 评论却直接 `songOfAsync` 查空显示「本地歌曲没有平台评论」，请求根本没发。
 */
export async function ensureSong(track: LocalTrack, bail?: () => void): Promise<SearchSong | null> {
  const hit = songOf(track.id) ?? await songOfAsync(track.id)
  if (hit) return hit
  const found = await findSongByTrack(track, bail)
  if (!found) return null
  registry.set(track.id, found)
  persistRegistry()
  return found
}

/**
 * 同一条曲目的补图任务只发一次（id → Promise）。
 *
 * 为什么要有这层：整队补图是在 React effect 里跑的，每补到一张封面就会触发
 * 一次重渲染、effect 重跑，旧的 worker 被 cleanup 掉——**它手上那个请求还在飞**。
 * 如果只是「问过就记一笔」，这些 in-flight 的结果会被丢掉还永远不再重试，
 * 表现就是「补到前几张就不动了」。缓存 Promise 以后，新一拨 worker 拿到的
 * 是同一个 Promise，结果一定落得下来。
 */
const coverJobs = new Map<string, Promise<string | null>>()

/** 两条搜索结果的档位声明取并集：声明只会「这次没报」，不会「这次报错了」 */
function mergeQualities(a?: string[], b?: string[]): string[] | undefined {
  if (!a?.length) return b
  if (!b?.length) return a
  return Array.from(new Set([...a, ...b]))
}

/**
 * 队列里这条在线曲目的封面（注册表没图就重搜一次）。给列表 / 播放页补图用。
 *
 * 注意不能直接用 `ensureSong` 的返回值：歌单详情（酷狗 `special/song`）入库时
 * 就把 `img: null` 一起写进注册表了，`ensureSong` 命中缓存就返回，**永远不会重搜**，
 * 表现就是「这批歌的封面怎么都补不出来」。所以这里要判断「命中但没图」，
 * 这种情况必须走一次搜索——搜索接口是带 `trans_param.union_cover` 的。
 */
export function coverForTrack(track: LocalTrack): Promise<string | null> {
  if (track.cover) return Promise.resolve(track.cover)
  const hitJob = coverJobs.get(track.id)
  if (hitJob) return hitJob
  const job = (async (): Promise<string | null> => {
    const hit = songOf(track.id) ?? await songOfAsync(track.id)
    if (hit?.img) return hit.img
    const found = await findSongByTrack(track)
    if (found?.img) {
      /*
       * 按 track.id 注册（酷狗同名不同 hash，别按平台 id 覆盖）。
       *
       * 但**档位声明要留**：这一趟只是为了补一张图，重搜回来的那条可能没有
       * `HQFileHash` / `SQFileHash`（接口降级，或命中了另一条精简结果）。
       * 整条覆盖会把「母带」这类声明一起抹掉，音质菜单跟着缩水——
       * 2026-12-03「重选标准之后母带选项就没了」的污染源之一。
       */
      const keep = hit ?? songOf(track.id)
      registry.set(
        track.id,
        keep ? { ...found, qualities: mergeQualities(keep.qualities, found.qualities) } : found,
      )
      persistRegistry()
      return found.img
    }
    /*
     * 本平台自己就没图 —— 酷我的榜单接口（`kbangserver/ksong.s`）**整份没有
     * 任何封面字段**（300 条里 0 条带 albumpic/musicPic），所以热歌榜怎么补都补不出来。
     * 这类只能跨平台借一张：按「歌名 + 歌手」去别家搜，挑有图且最像的那条。
     * 借图**不覆盖**注册表里的曲目信息（那是别家平台的 id，覆盖了取链会走错），
     * 只把 img 补进当前这条。
     */
    const pic = await findSongWithCover(track)
    if (pic?.img) {
      if (hit) {
        registry.set(track.id, { ...hit, img: pic.img })
        persistRegistry()
      }
      return pic.img
    }
    return hit?.img ?? found?.img ?? null
  })()
  coverJobs.set(track.id, job)
  return job
}

/**
 * 列表里一条在线曲目的封面（**不写注册表、不入队**，纯取图）。
 *
 * 榜单详情是「整份没有封面字段」的（酷我三个榜最典型：`kbangserver/ksong.s`
 * 300 条里 0 条带 albumpic），列表行就只能空着。这里按单曲向平台要一张：
 * 先走平台的 `getPic`（酷我用 `artistpicserver` 按 rid 换，一次一个 69 字节的小请求），
 * 拿不到再跨平台借——**和 `coverForTrack` 的区别是不碰注册表**：
 * 榜单动辄三百条，全塞进注册表会把 300 条的上限挤爆，在线取链就全失效了。
 *
 * 同一条曲目只发一次（缓存 Promise），列表滚动反复触发也只花一个请求。
 */
const songCoverJobs = new Map<string, Promise<string | null>>()

export function coverForSong(sg: SearchSong): Promise<string | null> {
  if (sg.img) return Promise.resolve(sg.img)
  const key = `${sg.source}:${sg.id}`
  const hitJob = songCoverJobs.get(key)
  if (hitJob) return hitJob
  const job = (async (): Promise<string | null> => {
    const api = apiFor(sg.source)
    if (api?.getPic) {
      try {
        const url = await withTimeout(api.getPic(sg), 6_000, '取封面超时')
        if (url) return url
      } catch { /* 换不到就往下走跨平台 */ }
    }
    const pic = await findSongWithCover({
      id: onlineId(sg), path: '', title: sg.name, artist: sg.singer.join(' / '),
      album: sg.albumName, duration: sg.interval, format: 'mp3', bitrate: null,
      sampleRate: null, cover: null, mtime: 0, size: 0,
    })
    return pic?.img ?? null
  })()
  songCoverJobs.set(key, job)
  return job
}

/**
 * 跨平台找一张封面：只要**带图**的候选。
 *
 * 和 `findSongByTrack` 的区别是「宁可多搜几家，也不接受没图的结果」——
 * 那条只要名字对得上就返回，本平台恰好没图时就白跑一趟。
 */
async function findSongWithCover(track: LocalTrack): Promise<SearchSong | null> {
  const name = (track.title || '').trim()
  if (!name) return null
  const singers = (track.artist || '').split(/\s*[/、]\s*/).map(s => s.trim()).filter(Boolean)
  const keyword = `${name} ${singers[0] ?? ''}`.trim()
  const target = { name, singer: singers, interval: track.duration || 0 }
  const own = platformOfTrackId(track.id)
  const order: PlatformSource[] = own
    ? [own, ...FALLBACK_ORDER.filter(p => p !== own)]
    : [...FALLBACK_ORDER]

  for (const p of order) {
    const api = apiFor(p)
    if (!api?.supportsSearch) continue
    try {
      const res = await withTimeout(api.search(keyword, 1, 8), 5_000, '搜索超时')
      let best: SearchSong | null = null
      let bestScore = 0
      for (const c of res.list) {
        if (!c.img) continue
        const sc = scoreMatch(target, c)
        if (sc > bestScore) { bestScore = sc; best = c }
      }
      if (best && bestScore >= MATCH_MIN) return best
    } catch {
      /* 这家问不出来就换下一家 */
    }
  }
  return null
}

/**
 * 在线曲目 → 可播直链。
 *
 * 三级兜底，**任何一级成功就返回**，用户不需要点「换源」：
 *   1. 上次跨平台兜底成功的那条（命中就省掉一轮必然失败的等待）
 *   2. 这首原本所在的平台（音源降级链 + 逐档降音质）
 *   3. 其他平台：搜同名歌 → 打分挑最像的 → 取链
 * 只有三级全挂才抛错，提示里写清「哪几个平台试过、各自为什么不行」。
 */
export async function resolvePlayUrl(
  track: LocalTrack,
  opts: {
    quality?: string
    exclude?: string[]
    sourceId?: string
    /**
     * 跳过这个平台。
     *
     * 用在「只拿到 30 秒试听」之后：试听是**平台账号权限**的问题，同一家的
     * 音源脚本换来换去都是同一段，只有换平台才有完整版（2026-11-01 用户反馈）。
     */
    skipPlatform?: PlatformSource
    /**
     * 「这一轮还有没有人要」。返回 true = 用户已经切到别的歌了，立刻收手。
     *
     * 只有播放那条路径需要传（`PlayerProvider` 按 `onlineSeq` 判断）；下载那条路
     * 不传 —— 下载是「用户明确排进队列的任务」，不该被切歌顶掉。
     */
    cancel?: () => boolean
  } = {},
): Promise<ResolvedPlay> {
  /*
   * 「没导音源」必须在**搜索之前**就报出来。
   *
   * 搜索走平台 API、不依赖音源脚本，所以没有音源时照样能搜到歌，
   * 一直走到「出直链」才失败——那一刻报的是「暂时取不到这首歌的音源」，
   * 和「有音源但这首没版权」一模一样（2026-12-03 反馈）。
   *
   * `settle` 只在有装载在跑的时候等（正常情况立即返回），
   * 用来避开冷启动那一拍「列表还是空的」。
   */
  await sourceManager.settle(1500)
  if (sourceManager.knownEmpty()) throw new NoSourceError('empty')
  if (sourceManager.allDisabled()) throw new NoSourceError('disabled')

  /** 这一轮从什么时候开始：后面用它决定「还值不值得再等一轮兜底」 */
  const t0 = Date.now()
  /** 已经作废就立刻退出：每个 await 边界都要问一次（见 [StaleResolve]） */
  const bail = () => {
    if (opts.cancel?.() === true) throw new StaleResolve()
  }
  /* 注册表里没有这条就重搜一次（见 ensureSong）。队列里存着歌名/歌手，
     能搜到就不该弹「搜索信息已过期」。 */
  const song = await ensureSong(track, bail)
  bail()
  if (!song) {
    // 连搜都搜不到（歌名被改过 / 平台全下架了）。这里不能报「没有音源」——
    // 那会把人骗去设置里导音源，其实换首歌就行。
    throw new Error('这首歌的搜索信息已过期，请重新搜一次')
  }
  const requested = opts.quality ?? (await getPreferredQuality())
  bail()

  const ownQuality = startingQuality(song, requested)

  const key = urlKeyOf(track.id, requested)
  if (canReuse(opts)) {
    const hit = urlCache.get(key)
    if (hit && Date.now() - hit.at < URL_TTL) {
      const { at: _at, ...rest } = hit
      // 命中缓存不算「刚发生」：重播同一首不再弹一遍提示
      return { ...rest, fresh: false }
    }
  }

  const build = (
    r: { url: string; sourceId: string; sourceName: string; quality: string; unverified?: boolean },
    platform: PlatformSource,
    extra: { switched: boolean; duration: number; matched?: SearchSong; fresh: boolean },
  ): ResolvedPlay => {
    const out: ResolvedPlay = {
      url: r.url,
      sourceId: r.sourceId,
      quality: r.quality,
      qualityLabel: qualityLabel(r.quality),
      sourceName: r.sourceName,
      platform,
      platformName: PLATFORM_NAMES[platform] ?? platform,
      requestedQuality: requested,
      switched: extra.switched,
      fresh: extra.fresh,
      duration: extra.duration,
      matchedName: extra.matched?.name,
      matchedSinger: extra.matched?.singer.join(' / '),
      lyricSong: extra.matched ?? song,
    }
    if (r.unverified) out.unverified = true
    if (canReuse(opts)) urlCache.set(key, { ...out, at: Date.now() })
    return out
  }

  const wantDur = track.duration || song.interval || 0

  /*
   * 三条泳道同时开跑，**谁先给出能播的链接用谁**（2026-10 改）。
   *
   * 以前是严格串行：先试记住的平台 → 再把本平台所有音源、所有档位依次试完
   * （每档还要落地校验一次，单档超时 6 秒）→ 确认彻底没戏了，才去别的平台搜。
   * 一首在 QQ 没有版权的歌，用户要干等好几秒才出声，这就是「播放还是很慢」。
   *
   * 现在：
   *   · 泳道「本平台」：音源之间**并行**竞速（见 SourceManager.getMusicUrl），
   *     不再是「音源 A 试完三档才轮到 B」；
   *   · 泳道「兜底平台」：上次记下的那个平台，一起跑；
   *   · 泳道「其它平台」：**延迟 HEDGE_MS 起跑**。本平台正常时（150~600ms）
   *     这轮搜索根本不会发出，省掉 4 次搜索 + 取链；本平台卡住了它才上场抢。
   *
   * 第一个成功的立刻返回，慢的那些结果直接丢弃——也不会写缓存，
   * 因为 `build()` 只在赢家身上调一次。
   */
  const lanes: Array<Promise<LaneWin>> = []
  let settled = false
  const checkActive = () => {
    if (settled) throw new LaneSkipped()
    bail()
  }

  /* 到这一步还没被顶掉，才值得为它开泳道 */
  bail()

  /*
   * 「兜底泳道提前上场」的记号。
   *
   * 兜底泳道故意延迟 HEDGE_MS 起跑，是为了给本平台留出机会（少发一轮搜索）。
   * 但有些失败**立刻就发生了**：这个平台压根没有能出链的音源脚本、脚本声明不支持、
   * 或者音源同步报错。这种情况下干等那 700ms 纯属浪费——用户点了歌，
   * 屏幕上只有「取链中…」。所以主泳道全部失败完的那一刻，直接把兜底叫醒。
   */
  let pendingMains = 0
  let wakeHedge: () => void = () => {}
  const mainsFailed = new Promise<void>(res => { wakeHedge = res })
  const asMain = (p: Promise<LaneWin>): Promise<LaneWin> => {
    pendingMains++
    return p.then(
      v => v,
      (e: unknown) => {
        if (--pendingMains === 0) wakeHedge()
        throw e
      },
    )
  }

  /* 泳道 1：上次兜底成功过的另一个平台（记得的，不重复提示「刚切过去」） */
  const known = subs.get(track.id)
  if (known && known.source !== opts.skipPlatform) {
    lanes.push(asMain((async (): Promise<LaneWin> => {
      bail()
      try {
        const r = await sourceManager.getMusicUrl(known.source, known.raw, startingQuality(known, requested), {
          bail: checkActive,
          exclude: opts.exclude,
          expectDuration: known.interval || wantDur,
          expectTitle: known.name,
        })
        return { kind: 'known', r, platform: known.source, dur: known.interval || wantDur }
      } catch (e) {
        // 已被其他平台或下一首顶掉的请求不能清掉新记下的版本。
        checkActive()
        if (subs.get(track.id) === known) subs.delete(track.id)
        throw e
      }
    })()))
  }

  /* 泳道 2：本平台（音源并行 + 逐档降音质）。判定为「只给试听」时直接不进这条泳道 */
  if (!skipOwnPlatform() && song.source !== opts.skipPlatform) {
    lanes.push(asMain((async (): Promise<LaneWin> => {
      bail()
      const r = await sourceManager.getMusicUrl(song.source, song.raw, ownQuality, {
        bail: checkActive,
        exclude: opts.exclude,
        sourceId: opts.sourceId,
        expectDuration: wantDur,
        expectTitle: song.name,
      })
      return { kind: 'own', r, platform: song.source, dur: wantDur }
    })()))
  }

  /* 泳道 3：其它平台找同一首歌（延迟起跑；主泳道全灭则立刻上场） */
  lanes.push((async (): Promise<LaneWin> => {
    if (pendingMains > 0) await Promise.race([sleep(HEDGE_MS), mainsFailed])
    checkActive()
    const skipSet = new Set<PlatformSource>([song.source])
    if (opts.skipPlatform) skipSet.add(opts.skipPlatform)
    const alt = await searchElsewhere(song, requested, skipSet, checkActive)
    if (!('platform' in alt)) {
      throw new Error(alt.errors.slice(0, 2).join('；') || '没有同名版本')
    }
    /*
     * 低分候选**不许抢跑**。
     *
     * 主泳道只是「慢」而不是「失败」的时候，一条 74 分的翻唱抢先返回，
     * 用户点的原版就被顶掉了 —— 这是「原版放出 DJ 版 / 别人唱的那版」的另一半来源。
     * 分数够高（歌名精确 + 歌手命中 + 时长对得上，见 `EARLY_MIN`）才允许抢；
     * 不够高就等主泳道真的失败，最多再等 6 秒（这么久还没结果，也基本没戏了）。
     */
    if (alt.score < EARLY_MIN && pendingMains > 0) {
      await Promise.race([mainsFailed, sleep(6_000)])
      if (settled) throw new LaneSkipped()
    }
    return { kind: 'alt', hit: alt, platform: alt.platform, dur: alt.matched.interval || wantDur }
  })())

  let win: LaneWin
  try {
    win = await Promise.any(lanes)
  } catch (e) {
    const all = ((e as AggregateError).errors ?? []) as unknown[]
    /* 被顶掉：原样往上抛，别拼成「各平台都没有可用音源」那种假失败 */
    if (all.some(x => x instanceof StaleResolve)) throw new StaleResolve()
    const reasons = all
      .map(x => (x instanceof Error ? x.message : String(x)))
      .filter(Boolean)   // LaneSkipped 是空的，不进提示

    /*
     * 最后一步：**允许未校验的地址**。
     *
     * 这是「失败率」这条线上最实在的一处收口。严格路径挂掉的原因里，很大一部分
     * 不是「没版权」，而是「探测那一下超时了」——慢网 / 大文件头 / 服务器慢响应。
     * 地址本身是好的、放出来能播，而我们把它当成失败弹给用户。
     * 洛雪没有这一步校验，所以它「能播」；用户对比下来就是「你这儿播不了」。
     *
     * 只对本平台这条要一次（跨平台那条匹配本身就不可靠，未校验风险太大）。
     * 硬失败（文件里是另一首歌 / 试听片段）不会走到这里，见 verify 里的软硬之分。
     */
    if (!skipOwnPlatform() && song.source !== opts.skipPlatform) {
      try {
        bail()
        /*
         * 整轮预算 11 秒：主泳道 7s + 兜底 7.7s 都没成的话，这里只剩不到 4 秒。
         * 剩余时间太短（<2s）就别再起一轮了——多等 2 秒还是失败，不如立刻报错
         * 让用户点「重试」，那样至少是他在掌控。
         */
        const left = 11_000 - (Date.now() - t0)
        if (left < 2_000) throw new Error('skip')
        const retry = await sourceManager.getMusicUrl(song.source, song.raw, ownQuality, {
          bail: checkActive,
          exclude: opts.exclude,
          sourceId: opts.sourceId,
          expectDuration: wantDur,
          expectTitle: song.name,
          allowUnverified: true,
          budgetMs: Math.min(6_000, left),
        })
        // allowUnverified 允许软校验兜底，重试直接通过校验的地址同样有效。
        bail()
        settled = true
        subs.delete(track.id)
        return build(retry, song.source, { switched: false, fresh: false, duration: wantDur })
      } catch (err) {
        if (err instanceof StaleResolve) throw err
        /* 连宽松兜底都没有：按原来的原因报错 */
      }
    }
    throw new Error(humanizeResolveFail(reasons))
  }
  // 赢了就把闸门关上：还在路上的兜底搜索看到这个标记就不再发请求
  settled = true
  bail()

  if (win.kind === 'alt') {
    /*
     * 只有「时长对得上」的那条才配被**记下来**。
     *
     * `subs` 是一句承诺：下次播这首歌直接走它，连搜都不搜。记错了就是永久的——
     * 2026-12-03 用户报「鼓楼原版有人声，放出来是纯音乐」：如果那次兜底拿的是
     * 一条伴奏（同名、同歌手、时长还只差两秒），之后每次点鼓楼都会直接复用它，
     * 而用户没有任何入口能纠正。
     *
     * 这一次仍然照播（它已经过了打分和落地校验），只是**不固化**：
     * 下次重新搜一遍，说不定那条更好的就在候选里。
     * 15 秒的容差比打分里的 30 秒宽——换平台的剪辑差异常有几秒，别误伤。
     */
    const durOk = !(win.dur > 0 && wantDur > 0 && Math.abs(win.dur - wantDur) > 15)
    if (durOk) subs.set(track.id, win.hit.matched)
    return build(win.hit, win.platform, {
      switched: true,
      fresh: true,
      duration: win.dur,
      matched: win.hit.matched,
    })
  }
  if (win.kind === 'known') {
    return build(win.r, win.platform, {
      switched: true,
      fresh: false,
      duration: win.dur,
      matched: known,
    })
  }
  /*
   * 本平台赢了：把「记得的兜底平台」清掉。
   *
   * 并行之后，「记住的兜底」不再一定先跑赢——本平台更快的话，播的明明是原平台那条，
   * 而 `subs` 里还留着上一轮的兜底记录，界面就会显示成「实际歌手是别的那条」。
   * 播放来自哪个平台，以赢的那条为准。
   */
  subs.delete(track.id)
  return build(win.r, win.platform, { switched: false, fresh: false, duration: win.dur })
}

/* ------------------------------------------------------------------ */
/* 在线歌词                                                            */
/* ------------------------------------------------------------------ */

/** 音频换源后，按实际播放的版本取词。冷启动没有注册表时仍可按原始 ID 请求。 */
export function lyricSourceId(id: string, audio?: SearchSong): string {
  const actual = audio ?? substitutedTo(id)
  return actual ? onlineId(actual) : id
}

export function lyricTarget(track: LocalTrack, audio?: SearchSong): SearchSong | null {
  if (audio) return audio
  const id = lyricSourceId(track.id)
  const actual = effectiveSong(track.id)
  // 补封面也可能更新注册表。它重搜到的近似结果不能当作原平台的精确 ID。
  if (actual && onlineId(actual) === id) return actual
  const source = platformOfTrackId(id)
  if (!source) return null
  const key = id.slice(('online:' + source + ':').length)
  return {
    source, id: key, raw: {}, name: track.title, singer: track.artist.split(/\s*[/、]\s*/),
    interval: track.duration, albumName: track.album,
  }
}

export interface OnlineLyric {
  text: string
  exact: boolean
  sourceId: string
  doc: LyricsDoc
  timing: 'words' | 'lines' | 'plain'
}

/** QQ 逐行词只给句首。用附近中文句子的字速限制长空档，避免把整段间奏都算作演唱。 */
function estimateQqLines(lines: LyricsDoc['lines']) {
  const rows = lines.map((line, i) => {
    const text = lyricName(line.text)
    const chars = /^\p{Script=Han}+$/u.test(text) ? Array.from(text).length : 0
    const gap = (lines[i + 1]?.time ?? 0) - line.time
    return { chars, gap, pace: chars >= 4 ? gap / chars : 0 }
  })
  rows.forEach(({ chars, gap }, i) => {
    if (!chars || gap < 2) return
    const nearby = rows.slice(Math.max(0, i - 4), i + 5)
      .filter(row => row !== rows[i] && row.pace >= 0.12 && row.pace <= 0.65)
      .map(row => row.pace).sort((a, b) => a - b)
    const pace = nearby.length >= 3 ? nearby[Math.floor(nearby.length / 2)] : 0.34
    const span = Math.max(1.5, chars * pace)
    if (gap > span * 1.3) lines[i].estimatedDuration = span
  })
}

export function readOnlineLyric(text: string, sourceId: string, exact: boolean): OnlineLyric | null {
  if (typeof text !== 'string' || !text.trim()) return null
  const lines = parseLrc(text)
  const source = platformOfTrackId(sourceId)
  const timing = lines.some(l => l.words?.length) ? 'words' : lines.length ? 'lines' : 'plain'
  if (source === 'tx' && timing === 'lines') estimateQqLines(lines)
  return {
    text, exact, sourceId, timing,
    doc: {
      source: 'online', plain: text, lines: lines.length ? lines : plainLyricLines(text),
      provider: source ? platformName(source) : undefined,
    },
  }
}

// 播放、预告和切回同一首可能同时要同一份词。只合并网络请求，取消和落盘归各调用方。
const lyricJobs = new Map<string, Promise<string>>()
async function requestLyric(song: SearchSong): Promise<string> {
  const api = apiFor(song.source)
  if (!api?.getLyric) return ''
  const key = onlineId(song)
  const existing = lyricJobs.get(key)
  if (existing) return existing
  const job = withTimeout(Promise.resolve().then(() => api.getLyric!(song.songmid || song.id, song.id, song.raw)), 8000, '歌词请求超时')
    .then(r => r.lyric || '').catch(() => '')
  lyricJobs.set(key, job)
  try { return await job } finally { lyricJobs.delete(key) }
}

/** 同名同长度的不同剪辑也可能错位。已知多句的时间不符时放弃替换。 */
export function alignedLyrics(base: OnlineLyric | null, candidate: OnlineLyric, duration: number): boolean {
  const lines = candidate.doc.lines
  const last = lines[lines.length - 1]
  if (last.time > duration + 1 || lines.some(l => l.words?.some(w => (w.end ?? w.start) > duration + 1))) return false
  if (!base || base.timing === 'plain' || candidate.timing !== 'words') return true
  // 副歌重复时按出现次序配对。次数不一致时不猜哪一句被合并了。
  const anchors = (rows: LyricsDoc['lines']) => {
    const times = new Map<string, number[]>()
    for (const row of rows) {
      const key = lyricName(row.text)
      if (key.length < 2) continue
      const list = times.get(key)
      if (list) list.push(row.time)
      else times.set(key, [row.time])
    }
    return times
  }
  const original = anchors(base.doc.lines)
  const gaps: number[] = []
  for (const [text, times] of anchors(lines)) {
    const at = original.get(text)
    if (!at || at.length !== times.length) continue
    times.forEach((time, i) => gaps.push(Math.abs(time - at[i])))
  }
  if (gaps.length < 2 && Math.min(base.doc.lines.length, lines.length) >= 5) return false
  if (!gaps.length) return true
  gaps.sort((a, b) => a - b)
  return gaps[Math.floor(gaps.length / 2)] <= 0.55
}

interface LyricOptions {
  audio?: SearchSong
  active?: () => boolean
  onOwn?: (r: OnlineLyric) => void
  cached?: OnlineLyric | null
}

/** 本平台逐字 > 同版本逐字 > 本平台逐行 > 其他逐行 > 纯文本。 */
export async function onlineLyric(
  track: LocalTrack, exactOnly = false, options: LyricOptions = {},
): Promise<OnlineLyric | null> {
  const id = lyricSourceId(track.id, options.audio)
  const active = () => lyricSourceId(track.id, options.audio) === id && (options.active?.() ?? true)
  if (!effectiveSong(track.id)) await ensureRegistry()
  const song = lyricTarget(track, options.audio)
  if (!song || !active()) return null
  const own = readOnlineLyric(await requestLyric(song), id, true)
  if (!active()) return null
  if (own) options.onOwn?.(own)
  if (own?.timing === 'words') return own
  const cached = options.cached
  if (cached?.timing === 'words' && (!own || alignedLyrics(own, cached, song.interval))) return cached
  const best = cached?.timing === 'lines' && own?.timing !== 'lines' ? cached : own ?? cached ?? null
  if (exactOnly) return best
  const alt = await lyricElsewhere(song, best, active)
  if (!active()) return null
  if (alt?.timing === 'words') return alt
  if (best?.timing === 'lines') return best
  return alt?.timing === 'lines' ? alt : best ?? alt
}

// 跨曲目也共享并发上限。快速切歌时，已开始的原生请求可能尚未结束。
const lyricSearches = new Set<Promise<unknown>>()

/** 同时最多两家搜索。每家只取一个严格核验过的候选，已找到逐字或切歌后不再派发。 */
async function lyricElsewhere(
  target: SearchSong, base: OnlineLyric | null, active: () => boolean,
): Promise<OnlineLyric | null> {
  if (!target.name.trim() || !target.singer.length || !(target.interval > 0)) return null
  const keyword = (target.name + ' ' + target.singer[0]).trim()
  const order = FALLBACK_ORDER.filter(p => p !== target.source && apiFor(p)?.supportsSearch && apiFor(p)?.getLyric)
  const until = Date.now() + 10_000
  let next = 0
  let done = false
  const running = () => !done && active() && Date.now() < until
  const results: (OnlineLyric | null)[] = []
  const worker = async (): Promise<OnlineLyric | null> => {
    while (running() && next < order.length) {
      while (running() && lyricSearches.size >= 2) await Promise.race(lyricSearches).catch(() => {})
      if (!running() || next >= order.length) break
      const at = next++
      const api = apiFor(order[at])!
      try {
        const job = withTimeout(api.search(keyword, 1, 5), Math.min(3000, until - Date.now()), '搜索超时')
        lyricSearches.add(job)
        const res = await job.finally(() => lyricSearches.delete(job))
        if (!running()) break
        const best = res.list.filter(c => c.id && c.source === order[at] && sameLyricVersion(target, c))
          .sort((a, b) => Math.abs(a.interval - target.interval) - Math.abs(b.interval - target.interval))[0]
        if (!best) continue
        const text = await withTimeout(requestLyric(best), until - Date.now(), '歌词请求超时')
        if (!running()) break
        const result = readOnlineLyric(text, onlineId(best), false)
        if (!result || !alignedLyrics(base, result, target.interval)) continue
        if (result.timing === 'words') {
          done = true
          return result
        }
        results[at] = result
      } catch { /* 单个平台失败，继续下一家 */ }
    }
    return null
  }
  const jobs = [worker(), worker()]
  const first = await Promise.race(jobs)
  if (first) return first
  const words = (await Promise.all(jobs)).find(Boolean)
  return words ?? results.find(r => r?.timing === 'lines') ?? results.find(Boolean) ?? null
}

/** 跨平台兜底要搜一轮，必须带超时——某个平台慢不能把整条链路拖住 */
function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(msg)), ms)
    p.then(v => { clearTimeout(t); resolve(v) }, e => { clearTimeout(t); reject(e) })
  })
}

/* ------------------------------------------------------------------ */
/* 原生取链上下文（iOS 后台续播的底座）                                 */
/* ------------------------------------------------------------------ */

/**
 * 交给原生宿主的「接下来能播的歌 + 取链原料」。
 *
 * 为什么需要把原料（平台原始对象）搬过去：iOS 切后台后 WebView 的 JS 会被系统
 * 冻住，前端算好的直链表耗完就没人补了。原生内嵌 QuickJS 跑同一批音源脚本，
 * 只要手里有「平台 + musicInfo + 音质」，它就能自己一直往下接。
 *
 * `items` 的约定：**按播放顺序排，第一项是当前这首**（原生靠它定位「下一首」）。
 */
export interface NativeChainItem {
  index: number
  /** 曲目 id：原生据此去缓存目录找现成文件（离线后台） */
  id: string
  platform: string
  quality: string
  /**
   * 平台原始对象（洛雪 `musicInfo`），**已序列化成 JSON 文本**。
   *
   * 为什么不直接给对象：整张歌单几千首会一直躺在原生内存里，展开成对象树
   * 要十几 MB，iOS 后台会被系统按内存杀掉。原生只在取链时解析当前这一首。
   */
  raw: string | null
  duration: number
  title: string
  artist: string
  album: string
  cover: string
  /**
   * 这首收没收藏。
   *
   * 原生自己接歌（曲终自动接 / 锁屏点下一首）时，系统媒体卡上那颗 ♡ 是**原生**
   * 写的（`likeCommand.isActive`），它得知道这首收没收藏——不然用户在 App 里
   * 收藏过的歌，切过去就被抹成空心（2026-12-05 实报：「收藏状态和应用里的
   * 不一致，切歌再切回来收藏状态就消失了」）。
   */
  fav: boolean
  path?: string
}

/**
 * 递给原生的一个音源：**名字 + 脚本体**。
 *
 * 为什么不是路径：音源自 v0.4.5 起就不再「一个音源一个 .js 文件」，全部收在
 * `sources.json` 清单里、code 内嵌。清单地址是合成串 `…/sources.json#名字`，
 * 原生拿它去 read_to_string 只会 ENOENT——2026-11-24 用户日志里
 * `relay 失败 … 读不到脚本: No such file or directory` 就是这条，
 * 结果「有整张歌单、曲终却接不上下一首」。
 */
export interface NativeChainSource {
  name: string
  /** 洛雪 lx 脚本源码（正文随 IPC 递一次，原生自己起 QuickJS 跑） */
  code: string
}

/**
 * 启用的音源脚本（原生按这个顺序试，和这边的降级链一致）。
 *
 * 空正文的项直接剔掉：递过去只会让原生白加载一次再报「脚本是空的」，
 * 日志里还会多一条噪音。
 */
export function nativeScripts(): NativeChainSource[] {
  const all = sourceManager.list()
  const enabled = new Set(sourceManager.enabledIds())
  const out = all
    .filter(s => enabled.has(s.id) && s.status !== 'error')
    .map(s => ({ name: s.name, code: sourceManager.codeOf(s.id) }))
    .filter(s => s.code.trim().length > 0)
  /*
   * 隐藏兜底只作为「用户已经导入并启用了音源」时的最后一条通道。
   * 没导入任何音源、或全部被停用时绝不递过去——规矩是没音源就不能听歌。
   * 名字沿用「内置兜底音源」，但原生不会把它写给前端列表（前端只认自己的清单）。
   */
  if (all.length > 0 && all.some(s => enabled.has(s.id))) {
    const code = builtinSource.code()
    if (code.trim()) out.push({ name: '内置兜底音源', code })
  }
  return out
}

/** 平台登录 cookie（原生按域名注入，与这边 COOKIE_HOSTS 同一张表） */
export function nativeCookies(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const p of ['wy', 'tx', 'kg', 'kw'] as const) {
    const c = cookieOf(p)
    if (c) out[p] = c
  }
  return out
}

/**
 * 单首曲目的取链原料。返回 null = 原生接不了这首（本地文件另有 path，不走这里）。
 *
 * 注册表里没有原料时仍保留 id 和位置，原生可按 id 查整曲缓存。
 * raw 为 null 时不能交给音源脚本。
 */
export function nativeChainItem(
  track: { id: string; path?: string; duration?: number; title?: string; artist?: string; album?: string; cover?: string | null },
  index: number,
  quality: string,
  fav = false,
): NativeChainItem | null {
  const platform = platformOfTrackId(track.id)
  if (!platform) return null
  const song = effectiveSong(track.id)
  return {
    index,
    /* 原生拿它去缓存目录里找现成文件：断网时这是「还能不能接着放」的关键 */
    id: track.id,
    platform: song?.source ?? platform,
    quality,
    raw: song?.raw ? JSON.stringify(enrichMusicInfo(song.raw)) : null,
    duration: song?.interval || track.duration || 0,
    title: track.title ?? song?.name ?? '',
    artist: track.artist ?? song?.singer?.join('/') ?? '',
    album: track.album ?? song?.albumName ?? '',
    cover: normalizeCoverUrl(track.cover ?? song?.img) ?? '',
    /* 原生接歌推卡时要填这颗 ♡ */
    fav,
  }
}
