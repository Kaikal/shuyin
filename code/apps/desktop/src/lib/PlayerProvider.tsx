/**
 * 播放器状态：Rust 侧是唯一真相源，前端只持有快照 + 队列 UI 状态。
 * 队列（曲目顺序）是 UI 概念，由前端 PlaybackQueue 状态机管理；
 * 播放（progress/volume/playing）经事件流从 Rust 同步。
 */
import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
  type ReactNode,
} from 'react'
import {
  advance, clearQueue, currentTrack, cycleRepeat, enqueue, initialQueueState,
  playTracks, removeFromQueue, reorderQueue, skipNext, skipPrev,
  type LocalTrack, type LyricsDoc, type QueueState, type RepeatMode,
} from '@shuyin/core'
import { bridge, isAndroid, type PlayerStateSnapshot, type ScanProgressPayload, type ScanScope } from './bridge'
import { lastKnownPlayerState } from './native/android'
import { forceOnlineLyrics, loadLyrics, lyricAt } from './lyrics'
import { KEYS, SCAN_VERSION, settings } from './settings'
import { NoPlayableSourceError, type PlatformSource } from '@shuyin/lx-provider'
import { favRecOf, useFavs } from './favTracks'
import { mergeNativePending, recordHistory } from './history'
import {
  builtinSource, coverForTrack, effectiveSong, ensureRegistry, forgetResolved, forgetSubstitute, getPreferredQuality, isCacheCopyTrack, isNetworkFailure, isOnlineTrack, nativeChainItem,
  nativeCookies, nativeScripts, NoSourceError, noteQualityWorks, onlineLyric, pinSongs,
  qualityDropMatters, resolvePlayUrl, songOf, sourceManager, trackOfId,
  usableQualities,
} from './online'
import { cachedAudio, cachedAudioQuality, cachedAudioSource, dropCachedAudio, hasCachedAudio, noteNetworkWeak, warmCache } from './audioCache'
import { normalizeCoverUrl } from './coverHost'
import { cachedCoverPath, cachedLyric, rememberCover, rememberLyric, mediaCacheVersion } from './mediaCache'
import { isIOS } from './shellMode'
import { installIdleTracking, userActive, waitIdle } from './idle'
import { diag } from './diag'
import { parseLrc, plainLyricLines } from '@shuyin/core'

export interface PlayerSnapshot {
  playing: boolean
  position: number
  duration: number
  volume: number
  /** 在线曲目已缓冲到的秒数（本地恒 0），进度条画淡色第二层用 */
  buffered: number
}

/**
 * 队列的「内容指纹」。
 *
 * **不能用 `q.queue !== other.queue` 判断「队列变了没有」**：`commitQueue` 每次都
 * 产出新对象，引用永远不相等。2026-11-17 真机日志里的后果是补表自激：
 *
 *   一轮取链还没结束 → 定时器递来同队列的 pending → 收尾时按引用判定「变了下标」
 *   → 立刻重算 → 新一轮 `++prefetchSeq` 把上一轮作废 → `pf abort 被新一轮顶掉`
 *   连着出现，**一张表都递不出去**，原生 `pf` 恒为 0（用户看到的「只循环两首」）。
 *
 * 用内容比：下标 / 循环模式 / 顺序 / 每首的 id。
 */
function queueFingerprint(q: QueueState): string {
  return `${q.index}|${q.repeat}|${q.order}|${q.queue.map(t => t.id).join(',')}`
}

/**
 * 「原生停在曲末、但下标比界面靠后」时，认出这一帧说的是**哪一首放完了**。
 *
 * 后台 WebView 被系统冻住期间，原生一路 auto / relay 自己往下接，前端完全没跟上。
 * 醒来那一刻原生往往正停在某首的曲末（relay 现场取链、`playing=false`、进度=时长），
 * 帧里的 `index` 就是刚放完那首，而界面还停在几首之前。这种帧不能当「过期残值」丢掉：
 * 一丢，`ended` 分支会因为「下标对不上」装死，`silent-end` 又拿**界面那个旧下标**
 * 去算下一首，于是一口气往回跳好几首（2026-12-03 app(4).log：原生停在 23「满分」
 * 曲末，界面还在 18「公子向北走」，silent-end 把队列从 18 推到 19「别人」）。
 *
 * 但还有另一种长得一样的帧必须继续丢：原生 relay 已经把 `index` 推到**新歌**、
 * 位置却还是上一首的尾巴（2026-12-02「牡丹亭一秒没播」）。这时候按 at 往下接
 * 就会再跳一首。区分靠 `duration`——它是这段音频的真身：和 `queue[at]` 的元数据
 * 对得上，说明这帧说的就是 at 自己；对不上，那就是上一首的尾巴，别碰。
 */
function tailCatchUpIndex(
  q: QueueState,
  p: { index?: unknown; playing?: unknown; position?: unknown; duration?: unknown },
): number | null {
  const at = typeof p.index === 'number' ? p.index : -1
  if (at <= q.index || at >= q.queue.length) return null
  if (p.playing === true) return null
  const dur = typeof p.duration === 'number' ? p.duration : 0
  const pos = typeof p.position === 'number' ? p.position : 0
  if (!(dur > 0) || pos < dur - 3) return null
  const t = q.queue[at]
  if (!t || !(t.duration > 0)) return null
  if (Math.abs(t.duration - dur) > 5) return null
  return at
}

/**
 * 定时关闭的状态（安卓原生是唯一真相，见 apps/android/.../SleepTimer.kt）。
 *
 * `remain` 是**剩余秒数**，不是时间戳：原生每秒对一次墙钟，前端拿到的就是
 * 「还剩多久」，不用自己算 `endAt - now`（那还要处理系统时间被改的情况）。
 */
export interface SleepState {
  on: boolean
  /** 等当前这首放完就停（没有时间点） */
  track: boolean
  remain: number
}

interface PlayerCtx {
  queueState: QueueState
  current: LocalTrack | null
  snapshot: PlayerSnapshot
  scanning: boolean
  scanProgress: ScanProgressPayload | null
  library: LocalTrack[]
  libraryVersion: number
  lastScanAt: number | null
  /**
   * 启动恢复（队列 / 上次在听哪首 / 原生是否还挂着音源）跑完了没有。
   *
   * 分享深链（`shuyin://song`）冷启动时要等它：不等就 `playOne`，恢复那一轮
   * 后脚会把队列换回旧歌，把刚点的那首冲掉（用户 2026-12-27 反馈
   * 「点链接打开还在放原来那首」）。
   */
  ready: boolean
  /** 最近一次扫描覆盖的根目录 */
  lastRoots: string[]
  /** 上次扫描跳过的无效文件数（非音频 / 过短 / 录音） */
  lastSkipped: number
  /** 上次扫描是否被保护上限截断 */
  lastTruncated: boolean
  scanScope: ScanScope
  playList(tracks: LocalTrack[], index: number): void
  /** 单曲播放：已在队列就跳过去，否则追加到末尾再播（不替换现有队列） */
  playOne(track: LocalTrack): void
  next(): void
  prev(): void
  togglePlay(): void
  /** 明确「我要听」（媒体键 play / 系统卡 play）：即便正在取链也要出声，与 togglePlay 的「切换」语义不同 */
  play(): void
  seek(secs: number): void
  setVolume(v: number): void
  /**
   * 是否静音。
   *
   * 以前是各控件自己的一个 `useState`，只把**显示**的音量算成 0——图标变静音、
   * 滑杆归零，但播放器那边一点没动，声音照旧。用户点下去只会觉得按钮坏了。
   * 现在由这里统一：静音 = 真的把输出音量压到 0，取消时回到压之前的值。
   */
  muted: boolean
  /** 静音 / 取消静音（真正调音量，见上） */
  toggleMute(): void
  /**
   * 增量调音量（鼠标滚轮、多媒体键）。
   *
   * 和 `setVolume` 的区别只在静音态：直接拿 `snapshot.volume`（=0）做基准的话，
   * 静音时滚一下是从 0 爬到 0.05，几乎听不见；这里改用静音前的音量做基准。
   */
  nudgeVolume(delta: number): void
  cycleMode(): void
  setScrubbing(b: boolean): void
  addToQueue(track: LocalTrack, position: 'end' | 'next'): void
  /** 批量加入队列（本地音乐页多选） */
  addManyToQueue(tracks: LocalTrack[], position: 'end' | 'next'): void
  reorder(from: number, to: number): void
  remove(id: string): void
  /** 批量从曲库移除（不会删除磁盘文件） */
  removeTracks(ids: string[]): Promise<void>
  clear(): void
  refreshLibrary(): Promise<void>
  /** 扫描：fast（音乐文件夹）/ full（全盘）/ custom（指定目录） */
  scan(scope: ScanScope, dirs?: string[]): Promise<void>
  rescan(): Promise<void>
  removeTrack(id: string): Promise<void>
  /** 播放失败提示（一次性；UI 读走后自动清理） */
  lastError: string | null
  /**
   * 「当前这一首加载失败」的一句话，贴在歌词位上显示（播放条副标题 / 播放页歌词带 /
   * 歌词页）。空 = 没失败。
   *
   * 为什么要和 `lastError` 分开：`lastError` 是顶部那条带「重试 / 换源 / 停止」
   * 的横条，适合整轮失败；单曲失败切歌时一条条往上冒太吵（用户 2026-12-05 反馈）。
   */
  trackError: string | null
  clearError(): void
  /**
   * **用户按「停止」**：把这一轮取链连同它派生出来的自动行为一起撤掉。
   *
   * 取链失败之后，前端会自己排两件事：6 秒后×2 的「网回来再试」，以及 3 秒后的
   * 「自动切下一首」。如果一首都播不了（iOS 没导音源、断网），这两件事会互相
   * 接着来，用户看到的是「一直在加载 / 自己一首首往下跳」，界面上却没有任何
   * 能把它停下来的按钮——`clearError` 只是把红条收掉，机器还在底下转。
   * 这个函数是那颗真正能停的按钮：清定时器、作废在途结果、禁掉后续自动动作、
   * 再让原生停掉。
   */
  stopPlayback(): void
  /** 当前曲目的歌词（本地 lrc/内嵌 → 在线兜底），全应用共用一份 */
  lyrics: LyricsDoc | null
  lyricsLoading: boolean
  /** 重新取歌词；force=true 时强制走在线搜索；`q` 是用户手动填的歌名 / 歌手 */
  reloadLyrics(force?: boolean, q?: { title?: string; artist?: string }): void
  /** 当前是否在线曲目 */
  online: boolean
  /**
   * 正在加载音频（起播前的解码 / 在线取链 + 首段拉流）。
   * 播放按钮据此显示转圈，否则用户看到「未播放」会一直点播放。
   */
  loading: boolean
  /** 在线取链中的状态（换源 / 音质切换时也会亮） */
  onlineBusy: boolean
  /** 实际生效的音源名与音质档位（音源可能静默降级，这里是真实档位；音质存原始 key，如 320k） */
  onlineSource: string | null
  onlineQuality: string | null
  /** 当前平台可选的音质档位（来自音源脚本声明；不在列表里的档位置灰） */
  onlineQualities: string[]
  /**
   * 实际出链的平台名。跨平台兜底成功时**不等于**用户搜索时那个平台，
   * 播放条 / 播放页据此显示「其实是从哪来的」。
   */
  onlineVia: string | null
  /**
   * 跨平台兜底时，**真正在放的那条音频**的歌名/歌手。
   *
   * 兜底到别的平台，找到的可能不是同一个人的版本（翻唱 / 重制）。这时界面上的
   * 歌手如果还写着原曲目的人，就成了「名不副实」——这个字段让播放页可以显示
   * 真正在唱的人。只有歌手确实不同时才有值，正常播放是 null。
   */
  onlineActual: { name: string; singer: string } | null
  /** 非阻断的「已自动处理」提示（降档 / 换平台），和红色错误条分开 */
  onlineNotice: string | null
  clearNotice(): void
  /** 换一个音源重试当前曲目 */
  switchSource(): void
  /** 原地重试当前曲目（网络刚恢复、取链超时用；不拉黑音源） */
  retryCurrent(): void
  /** 换音质并从当前进度继续 */
  changeQuality(q: string): void
  /**
   * 定时关闭（安卓）。
   *
   * 传分钟数、`'track'`（播完这首）或 `null`（取消）。**返回后不等结果**：
   * 原生会把新状态塞进接下来的 `player://state`，这里只负责发命令。
   */
  sleep: SleepState
  setSleep(min: number | 'track' | null): void
  /** 音量保护（起播淡入 / 暂停淡出 / 被压低后缓慢回升），安卓原生执行 */
  audioGuard: boolean
  setAudioGuard(on: boolean): void
}

/**
 * 「已加载曲目」的标识：本地用路径，在线用 id。
 * 在线曲目的 path 是空串，拿 path 比较会导致每帧都判定「需要重新加载」。
 */
const trackKey = (t: LocalTrack): string => (isOnlineTrack(t) ? t.id : t.path)

/**
 * 曲库里不该出现的条目：旧版误落盘的播放缓存副本（`online_<平台>_<id>.mp3`）。
 *
 * 壳那边已经不再收录（`Library.kt`），但**已经写进 `library.json` 的旧条目还在**，
 * 而 `Library.tracks()` 优先读那份缓存。所以前端在每次拿曲库时再筛一遍：
 * 用户不需要为此重扫一次全库，也不必等下次装包。
 */
const cleanLibrary = (list: LocalTrack[]): LocalTrack[] =>
  list.some(t => isCacheCopyTrack(t)) ? list.filter(t => !isCacheCopyTrack(t)) : list

const Ctx = createContext<PlayerCtx | null>(null)

/**
 * 原生那一帧状态里「这次 resume 有没有落脚点」需要看的几个字段。
 *
 * **两套命名都要认**：Tauri（iOS / 桌面）走 camelCase，安卓的 Kotlin 桥是 snake_case。
 * 以前这里只写了 snake_case，于是 iOS 上 `track_path` 恒为 undefined →
 * 「原生手里有没有这首」永远判成没有 → 点播放走不到「一个 resume 就够」那条路，
 * 而是掉进重新加载（用户听到「咔一下、转圈、又从头放一遍」）。
 */
type LiveProbe = {
  index?: number
  playing?: boolean
  want?: boolean
  /** 原生正在重建输出流（iOS 拔耳机 / 蓝牙改道 / 被打断后恢复） */
  rebuilding?: boolean
  trackPath?: string | null
  trackUrl?: string | null
  track_path?: string | null
  track_url?: string | null
}

/** `startLoad` 的选项（冻结恢复重试时要原样带回去） */
type StartLoadOpts = {
  startAt?: number | (() => number)
  autoplay?: boolean
  restore?: boolean
  keepPause?: boolean
  why?: string
  bypassCache?: boolean
  fallbackQuality?: string
  keepSound?: boolean
}

/** 这一帧里「原生手上有没有一首已经加载好的歌」 */
function hasNativeSource(live: LiveProbe | null): boolean {
  if (!live) return false
  return !!(live.trackPath || live.trackUrl || live.track_path || live.track_url)
}

/**
 * 这一帧里原生报的「当前音源」（在线是 url，本地是 path；两套命名都认）。
 *
 * 原生状态帧只有 `index`、没有曲目 id：队列被换掉 / 列表里点了同一位置上的
 * 另一首歌时下标可能没变（0 → 0），光比 index 会把上一首的音源当成当前这首。
 * 帧里的 `track_url` / `track_path` 才说明原生手里真正装着哪条源。
 */
function nativeSrcOf(live: LiveProbe | null): string {
  if (!live) return ''
  return live.trackUrl || live.trackPath || live.track_url || live.track_path || ''
}

/**
 * 歌词统一入口。
 * 本地曲目：同名 .lrc / 内嵌 → lrclib 兜底；
 * 在线曲目：直接问平台（网易云/QQ/酷我/酷狗的歌词接口都通了），
 *           拿不到再退回 lrclib，避免「在线歌全部没歌词」。
 * `retry` 交给自动重试用：重试要真的重新打接口，不能命中空结果记录。
 *
 * **放在模块级**（不在组件里）：歌词预告（`pushLyricsForPlan`）要用同一份入口——
 * 它走 lrclib 的话，在线歌几乎都拿不到词（lrclib 对中文歌只有纯文本歌词），
 * 平台接口才有时间轴。两条路必须同源，否则「App 里有词、岛上没词」。
 */
async function lyricsFor(t: LocalTrack, retry = false): Promise<LyricsDoc> {
  if (!isOnlineTrack(t)) return loadLyrics(t, { retry })
  /*
   * 断网也要有词：先看上次在线拿到的那份有没有落盘（见 `mediaCache`）。
   * 在线曲目的音频已经能离线播（`audioCache`），歌词却每次都得重新联网，
   * 结果就是「没网时歌在响、词是空的」（用户 2026-11 反馈）。
   * 只有用户点「重新加载」（retry）时才无条件走网络并覆盖存量。
   */
  if (!retry) {
    const saved = await cachedLyric(t.id).catch(() => null)
    if (saved) {
      const lines = parseLrc(saved)
      if (lines.length) return { source: 'online', lines, plain: saved }
      if (saved.trim()) return { source: 'online', lines: plainLyricLines(saved), plain: saved }
    }
  }
  /*
   * 平台歌词（按歌曲 id 精确取）。**只有这一路拿到的词才落盘**：
   * 跨平台兜底 / lrclib 的结果是按歌名模糊匹配来的——歌名对得上、
   * 时间轴却可能是另一个版本（MV / 加长版 / DJ 版）的，高亮全错。
   * 缓存是**永久性**的（见 mediaCache），模糊结果一旦落盘就再也
   * 不会自愈（2026-11-21 平板「海屿你歌词对不上」就是这么来的：
   * 本平台偶尔失败一次，别家那份错时间轴的词存了一辈子）。
   * 模糊结果只在**本次会话**显示，下次播再重新问——本平台恢复后
   * 自然拿到对的那份。
   */
  const r = await onlineLyric(t)
  if (r.text.trim()) {
    const lines = parseLrc(r.text)
    if (r.exact) void rememberLyric(t.id, r.text, retry)
    return lines.length
      ? { source: 'online', lines, plain: r.text }
      : { source: 'online', lines: plainLyricLines(r.text), plain: r.text }
  }
  /* lrclib 兜底同样不落盘（按歌名模糊匹配，无法核对时间轴） */
  const fallback = await forceOnlineLyrics(t).catch(() => null)
  return fallback ?? { source: 'none', lines: [], plain: '' }
}

/**
 * 歌词预告：一次递几首。
 *
 * 从 6 提到 12（2026-12-09）。原来按直链的 6 首对齐——那时歌词只进原生内存，
 * 多递一首就多吃一次平台歌词接口。现在两条路都变宽了：
 *   · 递过去的词会命中 `lyric_prefetch` 的内存缓存（后台接歌直接有词）；
 *   · `lyricsFor` 里本平台精确取到的那份会**落盘**，原生换歌时按曲目 id
 *     直接读（见 `ios_media::bind_lyrics`）——所以多预取的每一首都是
 *     「后台断网也有词」的库存。
 * 12 首 ≈ 40 分钟的后台余量，再往上加就是白白吃平台配额。
 */
const LYRIC_PREFETCH_N = 12

/**
 * 把「接下来几首」的歌词递给原生（后台自动接歌时它要靠这个推卡上的当前句）。
 *
 * 背景：后台自动接歌走的是原生，前端 JS 冻着推不了「当前那首」的词表；
 * 原生手里没有词，锁屏卡第一行只能退回「歌名 - 歌手」（用户 2026-12-05 实报：
 * 「后台自动切歌时，灵动岛的歌词推送不过去，就只会显示歌名和歌手」）。
 * 所以在**前台**（预告表就是在前台算的）顺手把这几首的词也拉下来递过去。
 *
 * 三条规矩：
 *   · 用 `lyricsFor`（在线歌问**平台**接口）——lrclib 对中文歌基本只有纯文本歌词，
 *     没有时间轴，卡上按秒数取句会取到错的行；
 *   · **不 await**：取链那条命脉不能等歌词（`next_prefetch` 已经递出去了），
 *     歌词晚一步到不影响出声，晚很多步才影响卡上有没有词；
 *   · 拉不到就跳过——原生那边还有自己找 lrclib 的一条兜底。
 */
async function pushLyricsForPlan(
  plan: { index: number; track: LocalTrack }[],
  alive: () => boolean = () => true,
): Promise<void> {
  const items: Array<{ title: string; artist: string; lines: { t: number; x: string }[] }> = []
  const picked = plan.slice(0, LYRIC_PREFETCH_N)
  /*
   * 并发 3，不是一首一首来。
   *
   * 12 首串行等下来最坏要一两分钟（某个平台接口偶尔会卡到超时），
   * 而用户在十几秒里就会切下一首——那一轮的结果全过期，还占着平台配额。
   * 每轮都用 `alive` 认一下「这一轮还算不算数」，被新一轮顶掉就撒手。
   */
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      if (!alive()) return
      const at = next++
      if (at >= picked.length) return
      const doc = await lyricsFor(picked[at].track).catch(() => null)
      if (!alive()) return
      const lines = (doc?.lines ?? []).filter(l => l.time >= 0)
      if (!lines.length) continue
      const t = picked[at].track
      items.push({
        title: t.title ?? '',
        artist: t.artist ?? '',
        lines: lines.map(l => ({ t: l.time, x: l.text ?? '' })),
      })
    }
  }
  await Promise.all([worker(), worker(), worker()])
  if (!items.length || !alive()) return
  try {
    await bridge.invoke('lyric_prefetch', { items })
    void bridge.trace(`lyric prefetch send=${items.length}`)
  } catch {
    /* 桌面端没有这条命令（原生不需要：桌面没有锁屏卡） */
  }
}

export function usePlayer(): PlayerCtx {
  const c = useContext(Ctx)
  if (!c) throw new Error('usePlayer must be used within PlayerProvider')
  return c
}

export function PlayerProvider({ children }: { children: ReactNode }) {
  const [queueState, setQueueState] = useState<QueueState>(initialQueueState)
  const [snapshot, setSnapshot] = useState<PlayerSnapshot>({ playing: false, position: 0, duration: 0, volume: 0.8, buffered: 0 })
  /**
   * 定时关闭 / 音量保护（**安卓专属**，原生执行）。
   *
   * 状态由 `player://state` 每帧带回（原生是唯一真相）：这样连「设置完之后
   * WebView 被系统冻住」这种情况也是对的——定时器在原生那边照走，
   * 前端醒来读到的就是真实剩余时间。
   */
  const [sleep, setSleepState] = useState<SleepState>({ on: false, track: false, remain: 0 })
  const [audioGuard, setAudioGuardState] = useState(true)
  /** 静音开关（真值：`snapshot.volume` 此时就是 0） */
  const [muted, setMuted] = useState(false)
  /**
   * 静音前的音量。
   *
   * 用 ref 不用 state：它只在「取消静音」和「静音态下滚轮」两个瞬间被读，
   * 变化不需要重渲染；当 state 用反而会让 `value` 的 useMemo 多一条依赖。
   */
  const lastVolRef = useRef(0.8)
  /** `toggleMute` 里判当前状态用；`muted` 的闭包在 useCallback([]) 里永远是 false */
  const mutedRef = useRef(false)
  const [library, setLibrary] = useState<LocalTrack[]>([])
  const [libraryVersion, setLibraryVersion] = useState(0)
  const [scanning, setScanning] = useState(false)
  const [scanProgress, setScanProgress] = useState<ScanProgressPayload | null>(null)
  const [lastScanAt, setLastScanAt] = useState<number | null>(null)
  const [lastRoots, setLastRoots] = useState<string[]>([])
  const [lastSkipped, setLastSkipped] = useState(0)
  const [lastTruncated, setLastTruncated] = useState(false)
  const [scanScope, setScanScope] = useState<ScanScope>('fast')
  const [lastError, setLastError] = useState<string | null>(null)
  /**
   * 「这一首放不了」的提示，**不走顶部提示条**，而是贴在歌词位上。
   *
   * 用户 2026-12-05 的要求：加载失败一次就弹一条横在屏幕上方，切歌频繁时
   * 一串串往上冒，很烦。播放器本来就有现成的位置——播放条副标题、播放页的
   * 歌词带、整屏歌词页，都是「这会儿在唱什么」的位置，把「唱不了了」写在
   * 那儿最合乎直觉，也不用另开一块 UI。
   *
   * 与 `lastError` 的分工：
   *   · `lastError` 是**整轮 / 整队列**的毛病（都放不了、超时换源、试听片段…），
   *     它带着「重试 / 换源 / 停止」三个按钮，仍然走顶部那条；
   *   · `trackError` 只描述**当前这一首**，5 秒后自动切下一首，不需要按钮。
   */
  const [trackError, setTrackError] = useState<string | null>(null)
  const [lyrics, setLyrics] = useState<LyricsDoc | null>(null)
  const [lyricsLoading, setLyricsLoading] = useState(false)
  /**
   * 加载态：只在**用户能感知到等待**的时候亮（延迟 220ms 再显示，
   * 本地文件几十毫秒就出声，没必要闪一下转圈）。
   * 结束条件见 onPlayerEvent：出声 / 有时长 / 报错 / 超时兜底。
   */
  const [loading, setLoading] = useState(false)
  const loadingTimer = useRef(0)
  const loadingGuard = useRef(0)
  /** 正在进行一次加载（startLoad 起、出声/出错/超时止） */
  const loadingRef = useRef(false)
  /** 这次加载预期的时长：用来判断「Rust 报的时长已经是新曲目了」 */
  const loadExpect = useRef(0)
  /**
   * 这一轮加载的是队列里的第几首。
   *
   * 切歌时**上一首还在出声**：`player://state` 里 `playing` 仍是 true、时长也还是
   * 上一首的，于是 250ms 那一帧一到就把转圈收掉 —— 用户看到的是「点了下一首，
   * 封面换了，但播放键一直是暂停图标、不知道在取链」。结束判定必须要求
   * 「这一帧报的就是我在等的那一首」。
   */
  const loadIndex = useRef<number | null>(null)
  /** 这一轮加载是什么时候起的：给「下标对不上但确实在响」留一条兜底 */
  const loadAt = useRef(0)
  /**
   * 「用户点名的那一首，原生还没认账」——下标对齐的挡箭牌。
   *
   * 为什么不能只靠 `loadingRef` 挡住对齐：那个标记表示的是**转圈**，有三条路会
   * 提前把它收掉（出声 / 时长对上 / 「两秒了还在响但下标对不上」那条兜底），
   * 而换歌窗口里这三种情况**全都成立**——上一首还在出声、时长还是上一首的、
   * 帧里报的下标当然也不是新的。一收掉，`syncNativeIndex` 下一帧就把队列下标
   * 拽回旧歌，用户看到的正是「点了下一首 / 点了列表里那首，界面自己跳回来，
   * 要点几次才走」。
   *
   * 2026-11-29 app.log 的原始形状（间隔三秒，正好撞上 2 秒那条兜底）：
   *   `trace load ep=12 idx=15 why=next`
   *   `trace auto 对齐 idx=14`      ← 被拽回上一首
   *   `trace auto 对齐 idx=15 (帧index兜底)`  ← 又要等原生慢慢追
   *
   * 所以挡箭牌必须**独立于转圈**：点名即立，原生真的报出这个下标才算兑现，
   * 取链失败 / 用户停止 / 被新一轮顶掉也要撤。20 秒是死线，防止万一兑现不了
   * 把对齐永久挡死（iOS 后台接歌全靠它）。
   */
  const pendingIndex = useRef<number | null>(null)
  /** 挡箭牌立起的时间（见 `pendingIndex`）。**墙钟**：挂起期间照走，识别冻结残值全靠它 */
  const pendingAt = useRef(0)
  /**
   * 切后台那一刻还在取链的轮次（`onlineSeq` + 目标下标）。
   *
   * WKWebView 冻住后 `resolvePlayUrl` 的 promise 和 `setTimeout` 一起停在半空；
   * 回到前台时用它识别「这是冻结残值」，先跟原生 pending 接管结果对账 / 重试，
   * 不能再像以前那样一醒来就 loadfail → 3 秒后跳下一首。
   */
  const frozenLoad = useRef<{ seq: number; index: number; at: number } | null>(null)
  /** 本轮 `startLoad` 的选项：冻结恢复重试时沿用（进度 / 音质回退等语义不丢） */
  const lastLoadOpts = useRef<StartLoadOpts | undefined>(undefined)
  /** 回前台 / 残值 reject 的统一收口（定义在 startLoad 之后，经 ref 调用避免顺序问题） */
  const reconcileFrozenRef = useRef<(reason: string) => Promise<boolean>>(() => Promise.resolve(false))
  /**
   * 本轮加载起点的墙钟（Date.now()）。
   *
   * `loadAt`（performance.now）跨 iOS 挂起走不走没有保证；判断「冻结残值」必须用
   * 墙钟——挂起的十几分钟照样计入。取链整轮 ≤11s（online.ts 预算封顶），墙钟超
   * 20s 还挂着的 loadingRef / pendingIndex 一律是冻结前留下的残值。
   * 2026-12-01 两起事故同根：锁屏时点歌、确认帧没到 JS 就冻住，醒来残值还在——
   * next 拿旧下标算（98 错跳回 89）、对齐被永久挡死（卡片与声音分家 24 秒）。
   */
  const loadAtWall = useRef(0)
  const startLoading = useCallback((immediate = false) => {
    loadingRef.current = true
    loadAt.current = performance.now()
    loadAtWall.current = Date.now()
    window.clearTimeout(loadingTimer.current)
    /*
     * 本地文件几十毫秒就出声，220ms 后再亮转圈（闪一下反而像卡了）。
     * 在线曲目要先取链、再探活，一两秒才出声：点下去就得看见「在加载」。
     */
    if (immediate) setLoading(true)
    else loadingTimer.current = window.setTimeout(() => setLoading(true), 220)
    // 兜底：真卡死（网络挂住）也不能永远转圈
    window.clearTimeout(loadingGuard.current)
    loadingGuard.current = window.setTimeout(() => {
      /*
       * 15 秒没等到「出声 / 时长 / 报错」：**先跟原生对一次账**。
       *
       * 这一步是必须的：`player://state` 事件一旦断供（订阅没建起来、
       * WebView 被系统冻过一段），前端就再也不知道自己该不该结束加载，
       * 于是「取链中…」永远挂在播放条上，而 `loadingRef` 会让
       * 播放/暂停那颗键**一点反应都没有**（就是用户说的「点了都没反应」）。
       * 原生手里有真相：它说在放、或者已经有长度，就说明这次加载其实成了。
       */
      /*
       * **先无条件收掉转圈**，再去对账。
       *
       * 顺序不能反：兜底的全部意义是「无论如何让用户能继续操作」，
       * 一旦被 `await` 拖住（原生那边命令排队、`player_state` 迟迟不回），
       * 转圈就永远停在那里、`loadingRef` 永远为 true —— 按钮彻底变死。
       * 这一步以前是同步的两行赋值，改成异步之后必须保住这个性质。
       */
      loadingRef.current = false
      setLoading(false)
      void bridge.playerState().then(st => {
        /*
         * 原生确实在响（或者进度已经在走）：说明这次加载是成的，只是事件没送到。
         *
         * **不能拿 `duration > 0` 当判据**：在线曲目下发时带着平台的
         * `durationHint`，加载再怎么失败这个时长也一直在，照它判等于永远不判失败。
         */
        if (st.playing || st.position > 1) return
        /* 暂停态那一轮（`autoplay=false`）本来就该没声音，不算失败 */
        if (autoCancel.current) return
        /*
         * 等了二十秒还没出声、没报错、也没进度：**这一首不能就这么僵在这儿**。
         *
         * 以前这里只弹一句「再点一次播放试试」——用户点了歌，看到转圈，然后
         * 什么都没有；再点可能还是什么都没有。现在把它交给兜底出口：先按当前
         * 进度重载一次（多半是取链 / 建流卡住），还不行就跳下一首。
         */
        setTrackError('加载超时，正在换源重试…')
        salvageRef.current?.('loadtimeout')
      }).catch(() => {
        /* 连原生都问不到：同样按失败处理，别让这一首把播放停住 */
        salvageRef.current?.('loadtimeout')
      })
    }, 20000)
  }, [])
  const stopLoading = useCallback(() => {
    loadingRef.current = false
    loadIndex.current = null
    window.clearTimeout(loadingTimer.current)
    window.clearTimeout(loadingGuard.current)
    setLoading(false)
  }, [])
  const [onlineBusy, setOnlineBusy] = useState(false)
  const [onlineSource, setOnlineSource] = useState<string | null>(null)
  const [onlineQuality, setOnlineQuality] = useState<string | null>(null)
  /** 同步给 changeQuality 判断「点的是不是正在播的档位」——ref 不触发重渲染 */
  const onlineQualityRef = useRef<string | null>(null)
  useEffect(() => { onlineQualityRef.current = onlineQuality }, [onlineQuality])
  const [onlineVia, setOnlineVia] = useState<string | null>(null)
  const [onlineActual, setOnlineActual] = useState<{ name: string; singer: string } | null>(null)
  const [onlineNotice, setOnlineNotice] = useState<string | null>(null)
  /** 当前曲目实际用的音源 id（换源时要排除它） */
  const lastSourceId = useRef<string | null>(null)
  /**
   * 用户**在播放页 / 胶囊菜单里**给某一首手选的档位（trackId → 档位）。
   *
   * 不能写进全局偏好：这是「这首歌加载失败，先降到标准听个响」这种一次性动作，
   * 一旦落盘就变成「以后所有歌都按标准取」——2026-12-03 实测过两次：先抱怨
   * 「音质都只显示标准」，接着抱怨「重选标准之后母带选项就没了」。
   * 全局偏好只由「设置 → 播放 → 优先音质」改。
   */
  const qualityPickRef = useRef<Map<string, string>>(new Map())
  /**
   * 最近一次**真的取到链并播起来**的档位。
   *
   * 音质切换失败时要靠它回退：`onlineQuality` 在切换开始时就被置 null 了，
   * 拿它当 prev 常常是空的——回退没有落点，只能整首跳过
   * （2026-12-04「选了母带，一首都加载不出来，直接就跳了」）。
   */
  const lastGoodQualityRef = useRef<string | null>(null)
  /**
   * 「短曲终」计数（trackKey → 次数）。
   *
   * 元数据说 178 秒的歌，原生在 21 秒处报 EOF——拉流中途断开时 rodio 会把它
   * 当成自然结束。照常规 advance 就是用户说的「播放一半突然停了、直接跳走」
   * （2026-12-04 日志 `end idx=1 pos=21.57/178.20`）。这种要**换源续播**，
   * 换两次还短才认命跳下一首。
   */
  const shortEnd = useRef<{ key: string; n: number }>({ key: '', n: 0 })
  /**
   * 当前在线曲目已失败的音源 id（换源时排除，避免反复试同一个死源）。
   * 带上曲目标识：换歌必须复位，否则会一直排除上一个曲目的失败源。
   */
  const excluded = useRef<{ key: string; ids: string[] }>({ key: '', ids: [] })
  /** 在线取链的串行锁：连点两首时后发的请求要能取消前一个对状态的写入 */
  const onlineSeq = useRef(0)
  const scrubRef = useRef(false)
  /** 当前曲目是否在线——失败处理要区分：在线取链失败不自动跳歌 */
  const curOnlineRef = useRef(false)
  const lastPlayedIndex = useRef(-1)
  /**
   * 在线曲目「所有音源 + 所有平台都试过仍取不到链」时的自杀倒计时（3 秒）。
   *
   * 为什么不在 `lastError` 那条 effect 里做：那里靠错误文案当触发键，
   * 两首同名歌失败会得到一模一样的字符串 → 第二次不重渲染 → 倒计时不启动。
   * 这里按「每次加载失败」直接排一个定时器，与文案无关。
   */
  const skipTimer = useRef(0)
  /** 队列长度镜像：定时器回来时要判「整队都试过了没」，闭包里读 state 是旧值 */
  const queueLenRef = useRef(0)
  /** `next` 的镜像：定时器在 startLoad 之后才定义，靠它拿最新的那个 */
  const skipToNext = useRef<((from?: number) => void) | null>(null)
  /** 当前正在加载的曲目 + 下标：试听重试要用它再走一遍 startLoad */
  const curLoad = useRef<{ track: LocalTrack; index: number } | null>(null)
  /**
   * 这次的链来自哪个平台。试听识别之后要靠它跳过这一家——
   * 同一家换个音源脚本，多半还是同一段 30 秒试听。
   */
  const lastPlatform = useRef<PlatformSource | null>(null)
  /** 因为「只有试听」而跳过的平台（按曲目记：换歌清零，见 startLoad） */
  const trialSkip = useRef<{ key: string; platform: PlatformSource | null }>({ key: '', platform: null })
  /** 试听重试次数（按曲目记）。跳两次还都是试听就停手，把话说清楚 */
  const trialRetry = useRef<{ key: string; n: number }>({ key: '', n: 0 })
  /** 本轮连续失败次数（成功出声/取链成功即清零）：跳满一整圈还不行就停，别无限跳 */
  const pullFail = useRef(0)
  /**
   * **自动跳歌的连跳护栏**（2026-12-17 10:59 实锤之后加的）。
   *
   * 引擎死掉时「sending on a closed channel」每首 1 秒一次，salvage 一首
   * 重试一次就 skip，一秒一首连环吃了 26 首，整片歌从没播过——每首都有自己的
   * `rescue`/`pullFail` 计数，谁也管不到「整体在连环跳」这个形状。
   * 这里数的是「还没出声就又跳了一首」：连跳 6 首就熔断停手 + 明说。
   * 只有真的出声（见 playing effect）、用户停止或重新点名才解锁，
   * 时间窗过了不自动恢复——系统性故障不会自己好，自动恢复只会再来一轮。
   */
  const skipBurst = useRef({ n: 0, halted: false })
  /** 系统性故障（引擎没起来 / 通道关闭）：
   * 不是「这首没货」，skip 只会把整张歌单吃空。识别到就停手明说。 */
  const isFatalReason = (reason: string) =>
    /closed channel|音频输出|引擎未就绪/i.test(reason)
  /**
   * 这一轮「已经确认放不了」的曲目（`trackKey`）。
   *
   * 兜底跳转靠它避开：一首失败 → 跳下一首；下一首也失败 → 再跳，
   * **绝不绕回刚刚已经试死的那几首**（否则整圈转回来又是一轮无效加载）。
   * 整圈都标死 = 不是某首歌的问题（断网 / 音源全挂 / 队列全是过期记录），
   * 这时停下来说一句，比把 500 首刷一遍更像话。
   * 真的出声了 / 用户重新点名一首就清空（见 playing effect 与 `resumeIntent`）。
   */
  const deadKeys = useRef<Set<string>>(new Set())
  /**
   * 当前这首「自救」了几次：0=还没救，1=已按当前进度重载过一次（绕过缓存），
   * 再坏就干脆跳走。**按曲目记**：换歌清零，同一首不重复白救。
   */
  const rescue = useRef<{ key: string; n: number }>({ key: '', n: 0 })
  /**
   * 上一次处理过的原生错误。
   *
   * 安卓的 `error` 字段在重新 prepare 之前**每一帧都会重复出现**（`errorText`
   * 是持久字段，不是一次性），不去重的话兜底会在 250ms 内连跳两首。
   * 同一首 + 同一条文案，4 秒内只处理一次。
   */
  const errSeen = useRef<{ key: string; text: string; at: number }>({ key: '', text: '', at: 0 })
  /**
   * 卡死检测（看门狗里维护）：原生说在播、位置却连续不动。
   *
   * 流断在半路时最常见：`playing` 还是 true、`duration` 也还在，只是永远停在
   * 同一秒——以前没有任何路径能发现它，用户看到的就是「放着放着就卡住不动了，
   * 得自己点下一首」。20 秒不动 → 先在原地踢一脚（seek），还不动 → 走兜底。
   */
  const stall = useRef<{ key: string; pos: number; at: number; n: number }>({ key: '', pos: -1, at: 0, n: 0 })
  /**
   * 曲终静默检测（看门狗里维护）：**歌放完了，下一首一直没起来。**
   *
   * 2026-12-03 11:34 的 app.log（用户报「又出现了暂停」）就是这种：
   *   1. 第 9 首「待君还」的预告探活两轮都失败（`ahead 探活失败(第1轮/第2轮)`）；
   *   2. 第 8 首自然放完 → `end idx=8 pos=195.98/196.00`；
   *   3. 原生 `relay_next` 起了现场取链线程（30 秒/脚本 × 5 条），**返回 true
   *      所以没置 `ended`**；
   *   4. 取链两个多小时没回来 —— 原生一直 `playing=false`，前端既没收到
   *      `ended`、也没有 `error`，看门狗那条卡死检测又要求 `playing=true`，
   *      于是**谁都不管**：位置冻在 196/196，用户听到的就是「放着放着停了」。
   *
   * 规则（保守，只认「确实到末尾了」）：原生说没在播、没报错、不在加载、
   * 用户没按暂停，且进度已经贴到末尾 → 连续 2 拍（≈4 秒）就走兜底。
   * 只认末尾是为了**绝不跟用户抢方向盘**：中途的 `playing=false` 多半是
   * 用户在锁屏 / 耳机上按的暂停，那种必须尊重。
   *
   * `seen` = 「这一首真的响过」。恢复出来的暂停态（`restore noAuto`、上次退出时
   * 停在曲末）不响，不能被当成「曲终没接上」自己开播。
   */
  const silentEnd = useRef<{ key: string; at: number; seen: boolean }>({ key: '', at: 0, seen: false })
  /**
   * 「这首歌放不了」的唯一出口（实现在文件后段，事件流 / 加载兜底定时器通过它调用）。
   *
   * 为什么用 ref 转一道：完整的兜底要动 `advanceToPlayable` / `startLoad`，
   * 它们声明在那些 effect **后面**。沿用 `skipToNext` / `syncNativeIndex` 那套做法。
   */
  const salvageRef = useRef<((reason: string) => void) | null>(null)
  /**
   * 「跳到一个还能试的下一首」（跳过已经标死的）。
   * 与用户按的「下一首」不同：那个是**如实**走一步，哪怕这首刚才失败过也允许再试。
   */
  const skipToPlayableRef = useRef<((from: number, reason: string) => void) | null>(null)
  /**
   * 「这一轮加载我不想让它出声」。
   *
   * 用户在**取链途中**点了暂停：那一刻原生手里还没有播放器（`mp == null`），暂停
   * 命令落到空处；等 2~8 秒后链取回来，`startLoad` 照样按 `autoplay: true` 下发 ——
   * 声音就这么在「我已经按过暂停」之后响起来（用户 2026-11-15 报的
   * 「暂停了还是会继续播放音乐」，在线慢歌最容易复现）。
   *
   * 置 true 之后这一轮下发 `autoplay: false`：链照样取、播放器照样建（进度条/时长
   * 都正常），只是不自动起播；用户再点播放走 resume，不用再等一次取链。
   * 每次 `startLoad` 开头清掉，只影响被暂停的那一轮。
   */
  const autoCancel = useRef(false)
  /**
   * 用户意图代号：每按一次（播放 / 暂停 / 换歌）就 +1。
   *
   * 为什么光有 `autoCancel` 还不够（2026-11-15 真机日志）：
   *   `13:55:56.617 src=frontend pause` → `after pause playing=false`
   *   `13:55:56.748 open autoplay=true index=22`   ← 130ms 之后，迟到的加载
   *
   * `autoCancel` 是**前端自己**在「算 autoplay 的那一刻」读的布尔值，它管不住
   * 「已经在路上」的命令：这一轮取链在暂停**之前**出发，回来时暂停已经落地，
   * 但原生那边 `open(autoplay=true)` 照样把 `wantPlay` 置回 true，prepare 一完成
   * 就出声。弱网时这条链路能拖几秒，用户听到的就是「我明明暂停了，过一会儿又响」。
   *
   * 代号交给原生做最终裁决（见 PlaybackService.intentEpoch）：比当前代号旧的
   * `play_file/play_url` **照样准备音源，但强制不出声**——进度条、时长、后续
   * 秒播都在，只是不背叛用户按下的那一下。
   *
   * 注意 `startLoad` 必须在**入口**取一次代号并一路带着，不能在下发时现读：
   * 现读会拿到暂停之后的新号，等于把「迟到」这个事实抹掉了。
   */
  const epochRef = useRef(1)
  /** 用户按了一下 → 代号 +1 */
  const bumpEpoch = useCallback(() => ++epochRef.current, [])
  /**
   * 用户的动作明确表达了「我要听」：解开暂停锁。
   *
   * 只有点歌 / 上一首 / 下一首 / 按播放这几个入口调它。`startLoad` 自己**不调**——
   * 加载可能是后台发起的（队列编辑、原生对齐、试听重试），不该替用户改主意。
   */
  const resumeIntent = useCallback(() => {
    autoCancel.current = false
    bumpEpoch()
    /* 用户重新点名 = 新的开始：连跳护栏解锁（熔断不是给「人主动操作」用的） */
    skipBurst.current = { n: 0, halted: false }
    /*
     * 用户重新点名播放：把之前标死的曲目放出来重试。
     *
     * 他可能刚连上网络 / 刚换了音源脚本 / 刚发现是会员到期。「标死」只在
     * 这一轮自动跳转里有意义，不能变成永久黑名单。
     */
    if (deadKeys.current.size) deadKeys.current.clear()
    rescue.current = { key: '', n: 0 }
  }, [bumpEpoch])
  /**
   * 刚下发的 seek 目标。
   *
   * Rust 的 `player://state` 是 250ms 一帧的「解码器当前位置」，但 `Cmd::Seek` 要在音频线程
   * 里排到队才有结果——这一次事件往往还带着**跳转前**的位置。直接回写，界面就会
   * 「先弹回原处、再跳到你点的地方」。所以下发 seek 后开一个短窗口，窗口内凡是
   * 与目标差得远的位置一律丢弃（等到位置已经追上、或者窗口超时）。
   */
  const seekGuard = useRef<{ target: number; until: number } | null>(null)
  /**
   * 切歌之后、原生认账之前的「位置闸门」。
   *
   * `startLoad` 会在点下去那一拍把进度条拉回 0，但 `player://state` 是 250ms 一帧
   * 接着推的，而这时原生手里装的还是**上一首**——每一帧都带着上一首的位置。
   * 于是刚归零的进度条在半秒内被推回原处，用户看到的就是「切歌了进度条没动」；
   * 更糟的是取链慢/失败时 `salvage` 会拿 `snapshot.position` 当续播点，
   * 上一首的 1:30 就变成新歌的起点 —— **从中间开始播**。
   *
   * 所以归零的同时立牌，直到原生报出这一首的 `index` 才把位置交回给它。
   * 墙钟计时（`Date.now`）：挂起期间照走，不会因为进程被冻而永久卡住。
   */
  const posGate = useRef<{ index: number; until: number }>({ index: -1, until: 0 })
  /**
   * 「这一首取链失败了」的记录，专供**网络恢复后自动重来一次**。
   *
   * 断网 / 刚重连那几秒里，所有平台的搜索都会超时（真机日志：
   * `msgs=各平台都没有可用音源（酷狗搜索超时；酷我搜索超时）`），用户清完缓存后
   * 每首都得重新取链，于是「好多歌都播放不了」。网一旦回来，这一首其实立刻能成功，
   * 可前端只在失败当时弹了个提示就停在原地 —— 用户只能自己去再点一遍。
   * 这里记住失败的那首，等 `navigator.onLine` 恢复（或看门狗发现网络通了）再试，
   * 最多两次，避免把请求打成雪崩。
   */
  const failRetry = useRef<{ track: LocalTrack; index: number; at: number; n: number } | null>(null)
  /** 自动重试次数（按曲目记）：重试本身会再调 `startLoad`，会把 `failRetry` 清掉，次数得单独存 */
  const retryTries = useRef<{ key: string; n: number }>({ key: '', n: 0 })
  /** Rust 侧当前已加载的曲目路径（用于「恢复上次曲目后点播放」时判断是否需要先加载） */
  const loadedRef = useRef<string | null>(null)
  /**
   * 前端最后一次**真正下发给原生**的音源：曲目 key + 当时给的 url / path。
   *
   * 原生状态帧只报 `index`、不报曲目 id。队列换了而当前下标没变（0 → 0）时，
   * 原生手里还挂着上一首的音源，只比 index 会把它当成「这首已经加载好了」：
   *   · 点播放直接 `resume()` 出**上一首**的声音（2026-12-27 华为日志：
   *     界面显示 Edge of the Knife，耳机里是风陵渡）；
   *   · 加载判定被上一首的时长骗过去（两首时长接近时），转圈提前收掉，
   *     用户点播放又落进「取消加载」分支，歌一直起不来。
   * 记下下发过的这条源，和帧里的 `track_url` / `track_path` 对一眼就能分清。
   * 只在 `playFile` / `playUrl` 真正发出时写；原生帧里没有源（被 stop / 还没 open）
   * 时清空。
   */
  const nativeSrc = useRef<{ key: string; src: string } | null>(null)
  /**
   * 原生手里装着的是不是**这首歌**（而不只是「同一个下标」）。
   *
   * 没下发过记录（页面重挂 / 会话接管，前端没参与那次加载）时退回只看下标，
   * 不挡原有行为；有记录时必须曲目 key 和帧里的音源都对得上。
   */
  const nativeHolds = useCallback((
    t: LocalTrack | null | undefined,
    live: LiveProbe | null,
    idx: number,
  ): boolean => {
    if (!t || !live || live.index !== idx || !hasNativeSource(live)) return false
    const held = nativeSrc.current
    if (!held) return true
    return held.key === trackKey(t) && (!held.src || held.src === nativeSrcOf(live))
  }, [])
  /** 恢复完成前不要回写队列：否则首帧的空队列会把上次的曲单覆盖掉 */
  const hydrated = useRef(false)
  /** 对外可见的 hydration 标记：深链要等它再点歌（见 PlayerCtx.ready） */
  const [ready, setReady] = useState(false)
  /** 本次启动是否从存档里恢复了曲目/进度 */
  const restored = useRef(false)
  /**
   * 待应用的恢复进度：启动时只恢复界面，不预加载音频。
   * 这样既不用在开机时解码文件（坏文件会触发一串报错），点播放时再从这里续上。
   */
  const resumePos = useRef(0)
  /** 恢复了「时长未知 / 0 时长」的曲目：Rust 侧没加载，别用它的 0:00 覆盖界面 */
  const lazyRestored = useRef(false)
  /**
   * 最新快照的镜像：定时落盘 / 批量移除时要读"此刻"的值，
   * 不能依赖闭包里的旧 snapshot。
   */
  const snapRef = useRef<PlayerSnapshot>({ playing: false, position: 0, duration: 0, volume: 0.8, buffered: 0 })
  snapRef.current = snapshot
  /**
   * 「原生自己接了下一首 → 把前端队列下标追上去」的唯一实现（下面 1750 行附近赋值）。
   *
   * 为什么要一个 ref 转一手：完整的对齐要动 `queueRef` / `curLoad` / `loadedRef`
   * 这些 ref，它们有一部分声明在看门狗 effect **后面**（`queueRef` 在 1754）。
   * 直接把逻辑写在 effect 里会撞上「用了还没声明的东西」，写两份又会漂移——
   * 这里沿用 `buildPrefetchRef` 那套：渲染期把最新实现挂到 ref 上，
   * 早声明的 effect 通过 ref 调。
   *
   * 为什么除事件流之外还要看门狗也调：**iOS 从后台回来时 `player://state` 事件
   * 流可能已经断了**（WebView 被冻过、订阅那段 await 抛错）。这种情况下的表现
   * 就是用户 2026-11-24 报的：歌在响、锁屏卡片也对，**App 里的封面标题停在
   * 上一首**——因为只有事件流那条路会对齐下标，而它没在跑。
   */
  const syncNativeIndexRef = useRef<(st: { auto?: unknown; relayed?: unknown; index?: unknown; playing?: unknown; position?: unknown; duration?: unknown }) => void>(() => {})
  /**
   * 「我刚刚点的那一下」——播放态的操作意图。
   *
   * 原生每 250ms 推一帧 state，而 pause / resume 走的是命令通道。点下去到命令真正
   * 生效之间，进来的那一帧很可能还是**发命令之前**采样的旧状态。以前事件流无条件
   * 覆盖 `playing`：点暂停 → 图标先变播放 → 被旧帧推回暂停 → 下一帧才再变播放。
   * 用户看到的就是「点暂停时图标快速闪三下」。
   *
   * 现在的规则：命令发出后的 `until` 之前，事件流里**与意图相反**的 `playing` 一律
   * 不采信（继续显示意图值）；原生一旦追平立刻解锁；超时也认命（那是真没生效，
   * 该回滚就回滚，不能永远卡在假状态上）。
   */
  const playWant = useRef<{ want: boolean; until: number } | null>(null)
  /**
   * 「刚才那一下 resume 到底响没响」的守护定时器。
   *
   * 用户报过的形状（2026-11-15）：「偶尔点击播放按钮但歌曲播不起来，这首歌是
   * 已缓存的歌曲，然后切换下一曲又切换上一曲又可以播放了」。
   *
   * 缓存歌不走取链，所以问题不在网络，在**原生那台播放器还起不起得来**：
   * 放完（ENDED）、被 `stop()` 过（IDLE）、或者解码器已经废了。这时 `resume()`
   * 是条静默命令——服务收到了、执行了、什么声音都没有，前端也没有任何回执可以
   * 分辨「已经响了」和「发出去没落地」。
   *
   * 所以按下去之后留一次回查：900ms 内原生还没报 `playing`，说明这台播放器救不回来，
   * 直接走一次完整加载（`startLoad`）——反正用户要的就是出声。切下一首再切回来
   * 能好，是因为那条路本来就走 `startLoad`；这里只是把它自动化。
   */
  const resumeGuard = useRef(0)

  /**
   * 进度快照的**合并提交**。
   *
   * 原生侧每 250ms 推一帧（暂停时也推）。以前每帧都 `setSnapshot`，等于整个 App
   * ——常驻挂载的播放页、曲库、歌单、歌词——每 250ms 整棵重渲染一遍。
   * 页面上任何动画都在跟这次重渲染抢主线程，用户看到的就是「哪哪都卡一下」；
   * 暂停后明明没有新信息，它也照样一秒四次地转。
   *
   * 现在只在真的变了的时候提交：播放态 / 时长 / 音量 / 缓冲，或位置跨过半秒。
   * 时间标签本来就是秒级显示，进度条 250ms 与 500ms 的步进肉眼分不出来。
   */
  /**
   * 事件流报上来的播放态要不要采信（见上方 `playWant` 的说明）。
   * 追平就解锁并返回原生值；没追平且还在宽限期内就保持意图值。
   */
  const settlePlaying = useCallback((remote: boolean): boolean => {
    const it = playWant.current
    if (!it) return remote
    if (remote === it.want) { playWant.current = null; return remote }
    if (performance.now() < it.until) return it.want
    playWant.current = null
    return remote
  }, [])

  const commitSnapshot = useCallback((next: PlayerSnapshot) => {
    const prev = snapRef.current
    const same =
      prev.playing === next.playing &&
      Math.abs(prev.duration - next.duration) < 0.01 &&
      Math.abs(prev.volume - next.volume) < 0.005 &&
      Math.abs((prev.buffered ?? 0) - (next.buffered ?? 0)) < 0.5 &&
      Math.round(prev.position * 2) === Math.round(next.position * 2)
    if (same) return
    snapRef.current = next
    setSnapshot(next)
  }, [])

  /**
   * 统一加载入口。本地曲目直接交给 Rust 读文件；在线曲目先取链再流式播放。
   * 「懒恢复」状态在真正加载后即结束，之后以 Rust 事件为准。
   */
  const startLoad = useCallback((
    track: LocalTrack, index: number,
    opts?: StartLoadOpts,
  ) => {
    lazyRestored.current = false
    loadExpect.current = track.duration || 0
    /* 新的一轮确实是前台发起的：之前冻结留下的残值标记作废（这一轮若再挂起会重新立） */
    frozenLoad.current = null
    lastLoadOpts.current = opts
    /*
     * **这里绝不主动清「暂停锁」。**
     *
     * 以前开头是 `if (!opts?.keepPause) autoCancel.current = false`，本意是
     * 「用户点了新歌，就该出声」。但 `startLoad` 不只被用户动作调用：
     * 队列编辑、原生对齐下标、试听重试、预告接下一首，都会进来。
     * 于是出现一个真机上抓到的形状（2026-11-15 日志）：
     *
     *   `src=frontend pause`  → 用户按了暂停
     *   `open[play_url] autoplay=true index=46`  ← 同一秒里，另一轮加载把它顶回来了
     *
     * 现在这条锁**只由用户的动作来解**（点歌 / 上一首 / 下一首 / 按播放，见
     * `resumeIntent()`）。谁发起的加载都不重要：用户最后一次是「暂停」，
     * 那这一轮就只准备音源、不出声。`keepPause` 参数因此失去了意义，保留只为
     * 兼容调用点。
    /*
     * 这一轮加载的代号：**入口取一次**，三条下发路径都带同一个值（见 epochRef）。
     * 取完就自增，等于「这一轮比之前所有操作都新」。
     */
    const ep = ++epochRef.current
    /*
     * 前端自己的这一笔也记进原生日志。
     *
     * 「歌自己停了」最难查的地方在于：原生的 `setPlaying want=false` 只说明**停了**，
     * 是换歌前的静音？某个 effect 又加载了一遍？还是用户真的按了？只有前端知道。
     * 现在每轮加载都留一行（`why` 说明来路），两端的日志能对上同一条时间轴。
     */
    const why = opts?.why ?? '?'
    void bridge.trace(
      `load ep=${ep} idx=${index} why=${why} online=${isOnlineTrack(track) ? 1 : 0}`
      + `${opts?.restore ? ' restore' : ''}${opts?.autoplay === false ? ' noAuto' : ''}`,
    )
    /* 手动换歌 / 上一首 / 下一首都从这里过：把上一次失败排的「3 秒后下一首」撤掉，
       否则用户刚点的新歌会被旧倒计时顶掉 */
    window.clearTimeout(skipTimer.current)
    /* 新的一轮开始：上一次失败留下的「网络回来再试」作废（用户已经自己换了一首） */
    failRetry.current = null
    /* 上一次「resume 没响」的回查也一并作废：它查的是上一首，不能拿它把新歌顶掉 */
    window.clearTimeout(resumeGuard.current)
    resumeGuard.current = 0
    const key = trackKey(track)
    const online = isOnlineTrack(track)
    /* 试听重试的记忆跟着曲目走：换一首就清零，别把上一首跳过的平台带过来 */
    if (trialSkip.current.key !== key) trialSkip.current = { key, platform: null }
    curLoad.current = { track, index }
    /* 新的一轮开始：上一首的失败提示不能赖在这首上（见 trackError 的注释） */
    setTrackError(null)
    /*
     * 这一轮取链的序号：任何新的一轮都会 +1，旧一轮在下一个 await 边界自己退出
     * （见 online.ts 的 cancel）。**必须在所有定时器/副作用之前取**，
     * 否则 900ms 那个「按住上一首」的定时器分不清自己是不是已经被顶掉了。
     */
    const seq = ++onlineSeq.current
    loadIndex.current = index
    /* 点名：这一首没被原生认账之前，谁都不许把下标对齐回旧歌（见 pendingIndex） */
    pendingIndex.current = index
    pendingAt.current = Date.now()
    startLoading(online)
    /*
     * **换歌立刻把进度条拉回起点。**
     *
     * 这一步只能在前后端这里做：`snapshot.position` 要等原生 `open` 成功、推回第一帧
     * 之后才会有新值，而在线曲目取链慢的时候要 3~13 秒（平台超时更久）。这段空窗里，
     * 封面 / 标题 / 歌词**已经**换成新歌了（它们来自 `queueState`，点下去就换），
     * 只有进度条还指着上一首的位置 —— 用户看到的就是
     * 「封面歌词都出来了，进度条还停留在原地」（2026-11-16 反馈）。
     * 取链失败时更糟：进度条永远停在那儿，看着像界面卡死。
     *
     * 两个例外：`restore`（恢复上次播放位置）和 `startAt`（换源 / 换音质保持进度），
     * 它们本来就要停在某个指定位置，清掉反而会跳回 0。
     */
    if (!opts?.restore && !opts?.startAt) {
      seekGuard.current = null
      /*
       * 立牌：从这一拍起，原生帧里的 position 一律不作数，直到它报出这一首。
       * 20 秒是取链的最坏预算（单轮 ≤11s）+ 起播缓冲，再久就是原生没认账，
       * 那时候宁可让它自己报位置，也不能把进度条钉死在 0。
       */
      posGate.current = { index, until: Date.now() + 20_000 }
      commitSnapshot({ ...snapRef.current, position: 0, duration: track.duration || 0, buffered: 0 })
    } else {
      /* 带 startAt / restore 的轮次本来就要停在指定位置，别让上一轮的牌继续生效 */
      posGate.current = { index: -1, until: 0 }
    }
    /*
     * `startAt` 支持函数形式：**在真正下发的那一刻**再取位置。
     *
     * 换音质那轮（keepSound）取链要 1~3 秒，期间旧档位一直在响、进度一直在走；
     * 位置若在点击那一下就定死，换过去会往回跳这几秒（把刚听过的再播一遍）。
     */
    const startAtNow = (): number =>
      typeof opts?.startAt === 'function' ? Math.max(0, opts.startAt()) : Math.max(0, opts?.startAt ?? 0)

    if (!online) {
      /* 本地曲目交给原生直接读文件，这一下就算「已加载」 */
      loadedRef.current = key
      nativeSrc.current = { key, src: track.path }
      void bridge.playFile(track.path, index, { ...opts, startAt: startAtNow(), autoplay: (opts?.autoplay ?? true) && !autoCancel.current, epoch: ep })
        .catch(e => {
          /*
           * 命令本身没落下去（原生崩了 / 文件读不了 / 桥断了）。
           *
           * 以前这里是 `void` 一个没有 catch 的 Promise：异常被吞掉，前端以为
           * 「已经交给原生」，于是没有转圈、没有提示、没有下一首——用户看到的是
           * 「点了没反应」，而且点几次都一样。交给兜底出口。
           */
          if (seq !== onlineSeq.current) return
          void bridge.trace(`playfile throw idx=${index} ${String(e).slice(0, 60)}`)
          loadedRef.current = null
          if (nativeSrc.current?.key === key) nativeSrc.current = null
          salvageRef.current?.(`playfile:${String(e).slice(0, 40)}`)
        })
      return
    }

    /*
     * 在线曲目要先取链（1~3 秒）：**这一段等待里必须把上一首按住**。
     *
     * 不按的话声音还在唱上一首、界面又还没换，用户会以为「没点中」再点一次
     * （2026-11-01 反馈）。本地曲目不用管——`playFile` 是立刻换源，多一次暂停
     * 反而多一段静音。
     */
    /* 换歌要重新加载，播放态由加载流程接管：意图锁在这里必须松开，
       否则「刚点暂停又点歌」会让事件流被旧意图按住 */
    playWant.current = null
    /*
     * 恢复会话（`restore`）时**不要**掐播放。
     *
     * 这一步是给「点歌换歌」用的：取链要 1~3 秒，这期间得把上一首按住，
     * 否则声音还在唱、界面已经换了。冷启动恢复时原生那边本来就没有实例，
     * 这一下是空操作；但安卓「切后台再回来」时页面会重挂一遍，此时原生
     * 正在出声——真被这里 pause 掉，就正好是用户说的「一打开就停」。
     * 会话接管的判据在前面的恢复段（`liveReady`），这里再兜一层：
     * 拿不准的时候，宁可让旧声音多响一秒，也不要无端掐断。
     *
     * **别按得太早**（2026-11-15 用户报「打开新歌单连点两次下一首，歌曲就会暂停播放」）：
     * 以前是进入这个分支立刻 `pause()`，之后整段取链都是静音。取链快（缓存 / 秒回）
     * 时听不出来，可一旦某一轮慢个几秒、或者干脆失败，用户听到的就是**点了就停、
     * 而且再也不响**。现在给 900ms 缓冲：
     *   · 900ms 内链回来了 → 从头到尾没静音，换歌是无缝的；
     *   · 超过 900ms → 才按下去，避免「界面已经换歌、声音还是上一首」；
     *   · 这一轮失败 → 上一首还在响（比一停到底好得多），提示照常弹。
     * 定时器跟着 `onlineSeq` 走：被下一轮顶掉的那一轮，不许再动播放状态。
     */
    /*
     * `keepSound`（换音质）那一轮不按：同一首歌，旧档位继续响到新档位接上。
     *
     * **自动续播 / 失败重试 / 降档回退 / 试听换源也不按。**
     * 这些轮次不是「用户点了别的歌、要把上一首掐掉」，而是上一首已经自然结束
     * 或本来就该被换掉。2026-12-20 的事故：iOS《主角》放完自动接下一首，取链
     * 超过 900ms，旧代码无条件挂这个定时器，到点发 `pause(why=load:ended)`——原生
     * 当成用户暂停写死 `pause_at` / 停输出；后来链取全失败、后台冻结，回前台
     * 已停成暂停态，看起来就是「播完就暂停、没有继续播放」。
     * 只有「用户主动换歌且上一首确实还在响」才需要把旧声音按住。
     */
    const autoAdvance =
      why === 'ended' || why === 'silent-end' || why === 'retry-net' ||
      why === 'quality-fallback' || why === 'trial' ||
      why.startsWith('skip:') || why.startsWith('salvage:')
    let pressTimer = 0
    const cancelPress = () => {
      if (pressTimer) {
        window.clearTimeout(pressTimer)
        pressTimer = 0
      }
    }
    if (!opts?.restore && !opts?.keepSound && !autoAdvance && snapRef.current.playing === true) {
      pressTimer = window.setTimeout(() => {
        pressTimer = 0
        if (seq !== onlineSeq.current) return
        setSnapshot(s => (s.playing ? { ...s, playing: false } : s))
        /*
         * 只做「换歌静音」：原生按 `why` 的 `load:` 前缀走 HaltForSwitch，
         * 不写用户暂停、不碰 `want_play` / `pause_at`。带上代号，比它旧的加载作废。
         */
        void bridge.pause(ep, `load:${why}`).catch(() => { /* 还没加载过 / 命令不存在：都无所谓 */ })
      }, 900)
    }

    if (excluded.current.key !== key) excluded.current = { key, ids: [] }

    setOnlineBusy(true)
    setOnlineSource(null)
    setOnlineQuality(null)
    setOnlineVia(null)
    setOnlineActual(null)
    setOnlineNotice(null)
    /*
     * **在线取链前先把目标同步交给原生**（2026-12-25「切歌单播放，立马锁屏」）：
     *
     * 取链要 1~11 秒，这期间用户锁屏 WKWebView 的 JS 会被立刻冻住，下面的
     * `resolvePlayUrl` promise 连 reject 都回不来；原生按这份 pending 用原料链
     * 现场取链接力，回前台再按原生结果对账，而不是等一个冻结的 promise。
     * `want` 与 `autoplay && !autoCancel` 同口径：暂停态预加载不能借它自动出声。
     */
    void bridge.setPendingTarget(index, {
      epoch: ep,
      want: (opts?.autoplay ?? true) && !autoCancel.current,
      id: track.id,
    })
    /*
     * 先看缓存。
     *
     * 听过的歌在本地有一份（见 lib/audioCache.ts），直接当本地文件播：
     * 点下去就出声，不用等「取链 → 探活」那两秒，也不再受直链过期影响。
     * 取链逻辑原封不动留在下面，缓存没命中就走它——两条路互不影响。
     *
     * 音质切换那一轮（`bypassCache`）必须**跳过缓存查询**：缓存里那份是旧档位
     * 出链落盘的，命中它等于把切换前的东西又播了一遍（2026-11-21 用户实测
     * 「切了音质没反应」）。直接走取链，成功后由 success 分支换掉缓存。
     */
    const cacheLookup: Promise<string | null> = opts?.bypassCache
      ? Promise.resolve(null)
      : cachedAudio(track.id, effectiveSong(track.id)?.interval || track.duration || 0, effectiveSong(track.id)?.name || track.title || '')
    void cacheLookup.then(hit => {
      if (seq !== onlineSeq.current) return
      if (hit) {
        /* 链已经在手上：不需要那 900ms 的「按住上一首」，直接换源 */
        frozenLoad.current = null
        cancelPress()
        /*
         * 命中缓存必须留痕。
         *
         * 「放出来不是这首歌」有两个完全不同的来源：刚取链取错了，还是**缓存里
         * 存的就是错的**（缓存按 id 永久定居，错一次就永远错，而且命中时根本不出网）。
         * 没有这行日志，两种在 app.log 里长得一模一样。带上时长，能和 pick 那行对账。
         */
        void bridge.trace(
          `cache hit idx=${index} "${track.title ?? ''}"`
          + ` want=${Math.round(track.duration || 0)}`
          + ` src=${cachedAudioSource(track.id) || '?'}`,
        )
        setOnlineBusy(false)
        setOnlineSource('本地缓存')
        pullFail.current = 0
        retryTries.current = { key: '', n: 0 }
        setLastError(null)
        setTrackError(null)
        /*
         * 缓存命中也要把音质选中态补上：这条路不走 resolvePlayUrl，
         * `onlineQuality` 以前一直没人设置，音质下拉「没有对应选中」。
         * 档位以缓存索引里记的为准（没有就按用户当前偏好兜底）。
         */
        void cachedAudioQuality(track.id)
          .then(q => qualityPickRef.current.get(track.id) ?? q ?? getPreferredQuality())
          .then(q => {
            if (seq !== onlineSeq.current) return
            setOnlineQuality(q)
            /* 缓存里存着这份 = 这个档位以前确实取到过 */
            if (q) { lastGoodQualityRef.current = q; noteQualityWorks(track.id, q) }
          })
          .catch(() => {})
        loadedRef.current = trackKey(track)
        nativeSrc.current = { key, src: hit }
        void bridge.playFile(hit, index, { ...opts, startAt: startAtNow(), autoplay: (opts?.autoplay ?? true) && !autoCancel.current, epoch: ep })
          .catch(e => {
            if (seq !== onlineSeq.current) return
            void bridge.trace(`playfile(cache) throw idx=${index} ${String(e).slice(0, 60)}`)
            loadedRef.current = null
            if (nativeSrc.current?.key === key) nativeSrc.current = null
            salvageRef.current?.(`playfile-cache:${String(e).slice(0, 40)}`)
          })
        return
      }
      /*
       * 换源重试（`bypassCache`）也要绕开 URL 缓存：上一轮缓存的正是刚拉流失败
       * 的那条地址，不丢就会把同一条坏链再喂回去（2026-12-21 22:06 日志里
       * salvage 重试 trace pick 仍是同一个 QQ master 地址）。
       */
      if (opts?.bypassCache) forgetResolved(track.id)
      resolvePlayUrl(track, {
        exclude: excluded.current.ids,
        skipPlatform: trialSkip.current.platform ?? undefined,
        /* 用户给这首歌手选过的档位优先；没选过就按全局偏好（resolvePlayUrl 内部读） */
        quality: qualityPickRef.current.get(track.id),
        /*
         * 已经被下一首顶掉了就别再往下取。
         *
         * 连点「下一首」时，每一轮取链都会「注册表重搜 → 本平台取链 → 跨平台搜索」，
         * 一路往原生 HTTP 线程池里塞请求。旧轮次不收手的话，最新那首的请求就排在队尾，
         * 超时被判成「没搜到」—— 用户看到的就是「快速切歌会播放失败」。
         * 这里让旧轮次在下一个 await 边界自己退出（见 online.ts 的 StaleResolve）。
         */
        cancel: () => seq !== onlineSeq.current,
      })
        .then(r => {
          if (seq !== onlineSeq.current) return
          /* 链已经在 JS 这边拿到了：旧冻结标记撤掉，回前台走普通对账即可 */
          if (frozenLoad.current?.seq === seq) frozenLoad.current = null
          cancelPress()
          setOnlineBusy(false)
          pullFail.current = 0
          retryTries.current = { key: '', n: 0 }
          /* 上一首的失败提示不能赖在新歌上：取链成功就撤掉 */
          setLastError(null)
          setTrackError(null)
          lastSourceId.current = r.sourceId
          lastPlatform.current = r.platform
          /* 未校验的地址要标出来：用户听出「有点不对劲」时，界面上得有据可查 */
          setOnlineSource(r.unverified ? `${r.sourceName} · 未校验` : r.sourceName)
          // 存原始 key（320k / flac …）：音质下拉的 option value 用它，存中文标签会对不上
          setOnlineQuality(r.quality)
          /* 「这档真的取到过」是菜单最硬的依据（平台声明经常缺档，脚本声明普遍虚高） */
          lastGoodQualityRef.current = r.quality
          noteQualityWorks(track.id, r.quality)
          setOnlineVia(r.switched ? r.platformName : null)
          /*
           * 兜底到的音频，歌手可能不是原曲目的人（翻唱 / 重制）。
           * 只有**真的不一样**时才上报，界面据此把「歌手」换成真正在唱的那个——
           * 用户反馈过「歌手和名字和实际播放的音频不是同一个」，这是那一半的修法。
           */
          setOnlineActual(
            r.switched && r.matchedSinger && r.matchedSinger !== track.artist
              ? { name: r.matchedName || track.title, singer: r.matchedSinger }
              : null,
          )
          /*
           * 选源凭证：**出现「放出来的不是这首歌」时，这是唯一的证据**。
           *
           * 2026-12-03 用户报「鼓楼原版有人声，播出来是纯音乐」——回看日志只有
           * `trace load ep=57 idx=58 why=next`，既没有平台、也没有歌名/歌手/时长，
           * 连「是不是同一首」都无从判断。跨平台兜底和本平台取链是两条路：
           * 前者有 `scoreMatch` 把关（伴奏 -45、版本不符 -70），后者**平台给什么
           * 就是什么**，唯一能核对的只有「时长对不对得上」。
           *
           * 所以这里把出链那条音频的原始信息原样记下来：
           *   · `got=` / `by=` 只在**和队列里的元数据不一致**时出现——这是最可疑的形状；
           *   · `dur` 和曲目时长差得多，说明是另一条录音（翻唱/现场/剪辑）；
           *   · `host` 用来分是不是某个音源脚本自己给的直链。
           */
          void bridge.trace(
            `pick idx=${index} "${track.title ?? ''}" <- ${r.platformName}/${r.sourceName}`
            + ` q=${r.quality} req=${r.requestedQuality ?? '?'} dur=${Math.round(r.duration || 0)}`
            + ` want=${Math.round(track.duration || 0)} sw=${r.switched ? 1 : 0}`
            + ` uv=${r.unverified ? 1 : 0}`
            + (r.matchedName && r.matchedName !== track.title ? ` got="${r.matchedName}"` : '')
            + (r.matchedSinger && r.matchedSinger !== track.artist ? ` by="${r.matchedSinger}"` : '')
            + ` host=${(/^https?:\/\/([^/]+)/.exec(r.url) || [])[1] ?? '?'}`,
          )
          /*
           * 「已自动处理」的非阻断提示。
           *
           * 这一版的目标是**不让用户看到失败**，但也不能什么都不说——
           * 用户明明选了无损，界面显示高品质，不说一句就成了「偷偷降级」。
           * 但提示要克制：换平台只说**刚发生的那一次**（重播不再弹），降档只在
           * 「无损掉成有损 / 320k 掉成 128k」这种真听得出来的情况说一句，
           * 母带→Hi-Res 不打扰（不然每首歌都弹，提示就成了噪音）。
           */
          const bits: string[] = []
          if (r.switched && r.fresh) {
            bits.push(`当前平台暂无资源，已切换至${r.platformName}`)
          }
          if (qualityDropMatters(r.requestedQuality, r.quality)) {
            bits.push(`音质已降至${r.qualityLabel}`)
          }
          if (bits.length) setOnlineNotice(bits.join(' · '))
          loadedRef.current = trackKey(track)
          nativeSrc.current = { key, src: r.url }
          void bridge.playUrl(r.url, index, {
            // 换平台后时长可能和搜索结果的元数据不同，进度条要用真实那条的时长
            durationHint: r.duration || track.duration,
            /* keepSound 那轮在这里取「此刻」的位置：旧档位响到这一刻才换过去 */
            startAt: startAtNow(),
            /* 取链途中用户按过暂停：照样建播放器，但别出声（见 autoCancel） */
            autoplay: (opts?.autoplay ?? true) && !autoCancel.current,
            /* 这一轮出发时的代号：比它新的暂停/播放已经发生时，原生会强制静音 */
            epoch: ep,
          }).catch(e => {
            if (seq !== onlineSeq.current) return
            void bridge.trace(`playurl throw idx=${index} ${String(e).slice(0, 60)}`)
            loadedRef.current = null
            if (nativeSrc.current?.key === key) nativeSrc.current = null
            salvageRef.current?.(`playurl:${String(e).slice(0, 40)}`)
          })
          /*
           * 出链成功就顺手在后台存一份，下次秒开。15 秒后才起手：前十几秒的带宽
           * 全留给「当前这首的缓冲」（用户听到的是「一卡一卡」）。
           *
           * 音质切换那一轮（`bypassCache`）要先把旧档位的缓存丢掉再存：
           * 同一首只按 id 存一份，不清的话 warmCache 看到已有条目直接跳过，
           * 缓存永远停在切换前的档位。**成功之后才丢**——离线时取不到链走不到这里，
           * 旧的缓存还是唯一的可播资源，不能先删。
           */
          const srcTag = `${r.platformName}/${r.sourceName}`
          if (opts?.bypassCache) {
            /* 先删后存：warmCache 的去重检查是同步的，得等索引里没有这条再调它 */
            void dropCachedAudio(track.id).then(() => warmCache(track.id, r.url, 15000, r.quality, srcTag))
          } else {
            warmCache(track.id, r.url, 15000, undefined, srcTag)
          }
        })
        .catch(async e => {
          if (seq !== onlineSeq.current) return
          /*
           * **冻结残值收口**（2026-12-25）：锁屏前发起的 `resolvePlayUrl` 在 JS 冻住
           * 期间不回；回前台后它可能带着旧超时直接 reject。此时不能像前台普通失败
           * 那样 loadfail → 3 秒后跳歌：先跟原生对账（后台 pending 可能已经接到歌），
           * 没接上就按本轮最新目标重试一次取链；重试本身再失败才走正常失败分支。
           */
          const frozenish = frozenLoad.current?.seq === seq
            || Date.now() - loadAtWall.current > 12_000
          if (frozenish && !autoCancel.current) {
            const handled = await reconcileFrozenRef.current('reject')
            if (handled || seq !== onlineSeq.current) return
          }
          if (seq !== onlineSeq.current) return
          if (frozenLoad.current?.seq === seq) frozenLoad.current = null
          cancelPress()
          setOnlineBusy(false)
          stopLoading()
          /*
           * 音质切换取不到链：回退原音质继续播 + 一句浅提示，不算失败。
           *
           * 用户的拍板（2026-11-21）：「取不到链接应该切换为原音质播放，给个提示
           * 就行，就说找不到这个音质的音乐」。不弹错误条、不排自动下一首——
           * 歌还在，只是这个档位没有资源。
           *
           * 原音质的缓存**还在**：旧档位落盘的文件只有在新档位取链成功后才被
           * dropCachedAudio 换掉，失败走不到那一步。所以回退这一轮不 bypass，
           * 大概率直接命中缓存秒回。
           */
          if (opts?.fallbackQuality) {
            void bridge.trace(`quality-fallback ep=${ep} idx=${index} from=${opts.fallbackQuality} msg=${String(e instanceof Error ? e.message : e).slice(0, 60)}`)
            setOnlineNotice('找不到这个音质的音乐，已切回原音质')
            /* 回退只记在**这首歌**上：播放页的临时降档不该改写全局偏好 */
            qualityPickRef.current.set(track.id, opts.fallbackQuality)
            /* keepSound 一路带上：回退轮大概率直接命中缓存，歌不该再断一次 */
            startLoad(track, index, { startAt: opts?.startAt, autoplay: true, keepSound: opts?.keepSound, why: 'quality-fallback' })
            return
          }
          // `NoPlayableSourceError` 自带一句人话（「暂时取不到播放地址…」），直接用它
          const detail = e instanceof Error ? e.message : String(e)
          /*
           * **没音源 ≠ 这首歌放不了。**
           *
           * 跳下一首毫无意义：每首都会一样失败，一路跳完整个歌单，用户听到的
           * 是一串空转。也不该把这歌标死——他导完音源点回来，同一首立刻能放。
           * 2026-12-03 反馈：没导音源时报的是「暂时取不到这首歌的音源」，
           * 和有音源但没版权长得一样，人会去查网络而不是去看音源设置。
           */
          if (e instanceof NoSourceError) {
            if (loadedRef.current === key) loadedRef.current = null
            /* 这首确定取不到链：原生那边的待播目标也撤掉，别在后台反复空试 */
            void bridge.clearPendingTarget(false)
            /* 也一样贴在歌词位：这句话恰恰最需要被看见，又不该在顶部反复弹 */
            setTrackError(detail)
            void bridge.trace(`nosource idx=${index} kind=${e.kind} msg=${detail}`)
            return
          }
          const name = track.title.length > 18 ? track.title.slice(0, 18) + '…' : track.title
          /*
           * **网被系统挂起 ≠ 这首歌废了**（2026-12-27 华为日志）。
           *
           * 后台放久了系统（Doze / 厂商省电冻结）会把整个进程的网掐掉：所有平台
           * 0~4ms 瞬间 DNS 失败，或者清一色搜索超时。这时换源、跳歌全都没用——每首
           * 都会一样失败，网一回来同一首立刻能放（日志里「演员」回前台命中缓存就响了）。
           * 所以这一轮**不标死、不自动切歌**，只记下这首等网回来重试
           * （`failRetry` + `netBack`，见看门狗与前后台对账）。
           */
          const netDown = isNetworkFailure(detail)
          /*
           * 音源 + 平台全试完还是没链 → 3 秒后自动切下一首（用户 2026-11-01 要求）。
           *
           * 两道上限，避免「整队列都没资源」时把歌单刷到底：
           *   · 队列只有一首 → 不跳（跳了还是它）；
           *   · 连挂 5 首 → 说明不是单曲的问题（断网 / 音源全挂 / 队列里全是过期记录），
           *     停下来留错误提示，比继续跳 500 首更好。
           * 失败计数的清零条件：取链成功 / 缓存命中 / 真的出声（见上面的 pullFail）。
           */
          if (!netDown) pullFail.current += 1
          /* 这一轮取链失败：前端这一侧的待播目标作废，别让原生后台继续拿旧目标空试 */
          void bridge.clearPendingTarget(false)
          /*
           * **这一首没加载成功，把「已加载」的记录抹掉。**
           *
           * `togglePlay` 判「要不要重新加载」看的是
           * `loadedRef.current !== trackKey(t) || snapshot.duration <= 0`。
           * 取链失败时如果 `loadedRef` 还留着这一首（上一轮缓存命中设的、或者
           * 原生对齐时写的），上面两条都不成立 —— 用户点播放只会发一个 `resume`
           * 到**没有音源的播放器**上，什么都不发生，看起来就是「这首彻底废了，
           * 怎么点都不响」（2026-11-16「好多歌都播放不了」）。
           * 抹掉之后同一首再点会老老实实重新取链。
           */
          if (loadedRef.current === key) loadedRef.current = null
          /*
           * 冷启动的预加载不排「3 秒后自动切下一首」。
           *
           * 那一刻音源脚本可能刚热起来、网卡刚连上（见 SourceManager.waitLoaded），
           * 一次失败就把整条队列往下刷 5 首，用户看到的是「一打开就自己乱跳」。
           * 启动失败就静静停在当前这首，点播放会重来一遍，那次是真有准备的。
           */
          /*
           * 用户已经按过暂停 / 停止：**不许再自己往下跳**。
           *
           * 这一条是「停不下来」的另一半：失败分支排的 3 秒跳歌倒计时是独立定时器，
           * 用户在那 3 秒里按了暂停并不会把它收掉，于是歌自己换掉、下一首继续
           * 转圈失败、再排下一跳。`autoCancel` 就是「用户最后一下是停」，它既然
           * 立着，这里就不能排（真要让它在加载完之后播，用户再点一下就行）。
           */
          const qLen = Math.max(queueLenRef.current, 1)
          const canSkip = !netDown && !opts?.restore && !autoCancel.current
            && qLen > 1 && pullFail.current <= Math.min(qLen, 12) && skipToNext.current != null
          /*
           * 「跳多少首才认命」按**队列长度**算，不再写死 5 首。
           *
           * 原来固定 5：一个 100 首的歌单里前 5 首恰好都是没资源的冷门歌，播放器
           * 就永远停在第 5 首上——后面 95 首能放的歌一首也听不到。现在给到「整圈」
           * 或 12 首（先到哪个算哪个）：12 是给「断网 / 音源全挂」留的止损线，
           * 免得 500 首每首等 3 秒一路刷到底。
           */
          if (!netDown) deadKeys.current.add(key)
          /* 取链失败也要留痕：不然「点了下一首就没声音」只能靠猜是网络还是音源 */
          void bridge.trace(
            `loadfail ep=${ep} idx=${index} why=${why} pull=${pullFail.current} skip=${canSkip ? 1 : 0}`
            + ` net=${netDown ? 1 : 0}`
            + ` name="${name}" msg=${detail.slice(0, 70)}`,
          )
          /*
           * 提示改贴在**歌词位**（播放条副标题 / 播放页的歌词带 / 歌词页），
           * 不再弹屏幕上方那条横条——切歌频繁时它一串串往上冒，用户 2026-12-05
           * 明确说「太烦了」。原文案里那句「3 秒后自动切到下一首」也一并收掉：
           * 自动切歌的节奏（3 秒 / 连续失败 800ms）一个字没动，只是不再把秒数
           * 写在界面上——连着挂几首时实际是 800ms，写 3 秒反而是假话。
           */
          setTrackError(netDown ? '网络暂不可用，恢复后自动重试' : canSkip ? '加载失败 · 即将切到下一首' : '加载失败')
          /*
           * 留一个「网回来就自己重来」的记号。
           *
           * 断网 / 刚重连那几秒所有平台都超时，这时候**不是歌的问题**：网一回来同一首
           * 立刻能取到。以前前端弹完提示就撒手，用户清完缓存后遇到的就是
           * 「好多歌都播放不了，得一首首自己重点」（2026-11-16）。
           */
          failRetry.current = { track, index, at: Date.now(), n: 0 }
          if (netDown) {
            /* 网的问题不是歌的问题：salvage 的重试额度还回去，网回来是全新的一轮 */
            rescue.current = { key: '', n: 0 }
            noteNetworkWeak()
          }
          /*
           * 这一首废了：挡箭牌撤掉（见 `pendingIndex`）。
           *
           * 不撤的话，后面「3 秒后自动切下一首」那一步会先把下标对齐回原生手里的
           * 旧歌，再被 skip 推着走一遍——用户看到的是失败之后界面来回跳。
           */
          if (pendingIndex.current === index) pendingIndex.current = null
          if (canSkip) {
            window.clearTimeout(skipTimer.current)
            skipTimer.current = window.setTimeout(() => {
              skipTimer.current = 0
              /*
               * 迟到的失败不再往下推：3 秒里当前这首已经被对齐/换走了
               * （冻结残值的 resolve 醒来才报错，而对齐已经把下标拽回正在响
               * 的那首）——这时候从失败下标算「下一首」会跳过正在听的歌的
               * 天然接续。响着的那首到点会自己接下一首（预告表/relay 现取）。
               */
              if (queueRef.current.index !== index) {
                void bridge.trace(`skipfail 撤：残值失败 idx=${index}，当前已在 ${queueRef.current.index}`)
                return
              }
              void bridge.trace(`skipfail ep=${ep} idx=${index} pull=${pullFail.current}`)
              /*
               * 走「跳到下一首还能试的」那条路（见 `skipToPlayable`）：
               * 它会把已经标死的曲目一路跳过去，整圈都死才停手。
               * 直接调 `next` 只会走一步，下一首如果也是过期记录，就再等 3 秒
               * 失败一次——用户听到的是一串「滴、滴、滴」的空转。
               */
              skipToPlayableRef.current?.(index, 'loadfail')
            }, /*
                * 第一首失败给 3 秒（用户能看清提示），连续失败就快速越过。
                *
                * 一个歌单里连着几首冷门歌都没资源时，每首等 3 秒 + 取链 11 秒
                * 的话，用户要干等一分多钟才听到第一首能放的。音乐播放器不该这样。
                */ pullFail.current <= 2 ? 3000 : 800)
          }
        })
    })
  }, [startLoading, stopLoading, commitSnapshot])

  /**
   * 原生在后台已经把这首接上了（或按 pending 跳过失败曲接到下一首）：
   * 前端立刻对齐下标 / 进度 / 转圈，并作废还在半空的旧取链 promise。
   *
   * 以前回前台只能靠 250ms 帧或 2s 看门狗的对齐，而 `loadingRef` / `pendingIndex`
   * 还会把对齐挡 20 秒；挡住期间冻结的 promise 一 reject 就 loadfail/跳歌。
   */
  const finishNativeTakeover = useCallback((st: PlayerStateSnapshot, why: string) => {
    window.clearTimeout(skipTimer.current)
    skipTimer.current = 0
    failRetry.current = null
    playWant.current = null
    stopLoading()
    setOnlineBusy(false)
    pendingIndex.current = null
    frozenLoad.current = null
    skipBurst.current = { n: 0, halted: false }
    /* 作废旧一轮 JS 取链：它迟到的 then/catch 看到 seq 变了都会安静退出 */
    onlineSeq.current += 1
    const q = queueRef.current
    const n = q.queue.length
    const valid = (v: unknown): number => (
      typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < n ? v : -1
    )
    const r = valid(st.relayed)
    const a = valid(st.auto)
    const nat = valid(st.index)
    const idx = r >= 0 ? r : Math.max(a, nat)
    if (idx >= 0) {
      const t = q.queue[idx]
      if (t) {
        lastPlayedIndex.current = idx
        loadedRef.current = trackKey(t)
        curLoad.current = { track: t, index: idx }
        loadExpect.current = t.duration || 0
        curOnlineRef.current = isOnlineTrack(t)
        if (q.index !== idx) {
          queueRef.current = { ...q, index: idx }
          setQueueState(s => (s.index === idx ? s : { ...s, index: idx }))
        }
      }
    }
    const cur = snapRef.current
    const playing = st.playing === true
    const position = st.position > 0 ? st.position : cur.position
    const duration = st.duration > 0 ? st.duration : cur.duration
    if (cur.playing !== playing || Math.abs(position - cur.position) > 0.2 || Math.abs(duration - cur.duration) > 0.2) {
      commitSnapshot({ ...cur, playing, position, duration })
    }
    setLastError(null)
    setTrackError(null)
    pullFail.current = 0
    retryTries.current = { key: '', n: 0 }
    void bridge.trace(
      `fg-native adopt idx=${idx} playing=${playing ? 1 : 0} relayed=${st.relayed ?? -1}`
      + ` auto=${st.auto ?? -1} why=${why}`,
    )
  }, [stopLoading, commitSnapshot])

  /**
   * 冻结残值 / 回前台的统一收口：
   *   1. 原生已经在播 → 采纳原生结果（含后台 pending 跳跃后的下标）；
   *   2. 原生明确被用户暂停/停止（带 pending 字段的新原生，`want=false`）→ 不替用户开播；
   *   3. 原生没接上 → 以本轮仍最新的目标（或原生已推进的目标）重试一次取链，
   *      旧冻结 promise 被 `onlineSeq` 作废，不会一醒来就 loadfail/跳歌。
   */
  const reconcileFrozenLoad = useCallback(async (reason: string): Promise<boolean> => {
    const round = onlineSeq.current
    const frozen = frozenLoad.current
    if (!(loadingRef.current || pendingIndex.current != null || frozen)) return false
    if (autoCancel.current) return false
    const st = await bridge.playerState().catch(() => null) as PlayerStateSnapshot | null
    if (!st) return false
    if (round !== onlineSeq.current) return false
    if (!frozen && !loadingRef.current && pendingIndex.current == null) return false
    const q = queueRef.current
    const n = q.queue.length
    const valid = (v: unknown): number => (
      typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < n ? v : -1
    )
    const r = valid(st.relayed)
    const a = valid(st.auto)
    const nat = valid(st.index)
    const nIdx = r >= 0 ? r : Math.max(a, nat)
    const pend = typeof st.pending === 'number' && st.pending >= 0 && st.pending < n ? st.pending : -1
    const wantT = pendingIndex.current ?? frozen?.index ?? curLoad.current?.index ?? q.index
    /* 1. 原生已经在出声：采纳（但排除「pending 还没交出去、响的还是旧歌」） */
    if (st.playing === true && nIdx >= 0) {
      const oldWhilePending = pend >= 0 && wantT >= 0 && nIdx !== wantT
        && r !== nIdx && a !== nIdx
      if (!oldWhilePending) {
        finishNativeTakeover(st, `native:${reason}`)
        return true
      }
    }
    /*
     * 2. 原生明确停在暂停/停止/让路态。只对新原生认（快照里带 pending 字段，
     * Android 旧快照没有）；否则会把安卓刚点歌还没 play_url 的 loading 误停。
     */
    if (st.want === false && typeof st.pending === 'number') {
      window.clearTimeout(skipTimer.current)
      skipTimer.current = 0
      failRetry.current = null
      playWant.current = null
      stopLoading()
      setOnlineBusy(false)
      pendingIndex.current = null
      onlineSeq.current += 1
      frozenLoad.current = null
      const cur = snapRef.current
      if (cur.playing !== false) commitSnapshot({ ...cur, playing: false })
      void bridge.trace(
        `frozen pause idx=${wantT} why=${reason} pending=${pend}`
        + ` playing=${st.playing === true ? 1 : 0}`,
      )
      return true
    }
    /* 3. 原生没接上：按最新目标重试取链（原生 relayed 可能已经跳到下一首） */
    let target = r >= 0 ? r : -1
    if (target < 0 && pend >= 0) target = pend
    if (target < 0 && wantT >= 0 && wantT < n) target = wantT
    if (target < 0) return false
    const t = q.queue[target]
    if (!t) return false
    frozenLoad.current = null
    if (q.index !== target) {
      queueRef.current = { ...q, index: target }
      lastPlayedIndex.current = target
      setQueueState(s => (s.index === target ? s : { ...s, index: target }))
    }
    const saved = lastLoadOpts.current
    void bridge.trace(
      `frozen retry idx=${target} why=${reason} pending=${pend} relayed=${r}`
      + ` want=${st.want === true ? 1 : st.want === false ? 0 : '?'}`
      + ` playing=${st.playing === true ? 1 : 0}`,
    )
    startLoad(t, target, {
      ...(saved ?? {}),
      why: `resume-frozen:${reason}`,
      autoplay: saved?.autoplay ?? true,
      restore: saved?.restore,
    })
    return true
  }, [startLoad, stopLoading, commitSnapshot, finishNativeTakeover])
  reconcileFrozenRef.current = reconcileFrozenLoad

  /* 启动：恢复音量/队列 + 拉取曲库 + 订阅事件 */
  useEffect(() => {
    let unsubs: Array<() => void> = []
    /* 「用户正在操作」的全局信号：后台预加载/落盘靠它让路（见 lib/idle.ts） */
    installIdleTracking()
    ;(async () => {
      const vol = await settings.get<number>(KEYS.volume)
      if (vol != null) {
        /*
         * 存档是 0 不能照搬。以前「点静音」走的是各自的本地 state，只有拖滑杆才会
         * 把 0 写进配置；谁拖到最左再退出，下次启动就静音启动、界面上又没有任何
         * 「你静音了」的提示。0 一律当没存过，回默认 0.8。
         */
        const v = vol > 0.001 ? vol : 0.8
        lastVolRef.current = v
        setSnapshot(s => ({ ...s, volume: v }))
        void bridge.setVolume(v)
      }
      const scope = await settings.get<ScanScope>(KEYS.scanScope)
      if (scope) setScanScope(scope)
      const roots = await settings.get<string[]>(KEYS.scanRoots)
      if (roots) setLastRoots(roots)

      /**
       * 在线音源：静默装载一次。
       * 不装的话「搜到了但播不了」，而用户根本没意识到要去设置页点一下加载。
       * 脚本是用户**导入**进来的，导入动作本身就已经是「我同意运行它」了，不必再点第二次。
       *
       * v0.4.5 起只认应用自己的数据目录（`sources.json` 清单，不扫文件夹）。
       * 旧版可能把音源目录指到别处（`sources.dir`）：那种自定义目录里的脚本
       * 先收进清单、再忘掉这个设置——从此音源只有一个家，且只能靠导入进清单。
       */
      let defDir: string | null = null
      try { defDir = await bridge.invoke<string>('sources_default_dir') } catch { defDir = null }
      const legacyDir = await settings.get<string>(KEYS.sourcesDir).catch(() => null)
      if (defDir && legacyDir && legacyDir !== defDir) {
        try {
          const legacy = await bridge.invoke<Array<{ path: string; name: string; code: string }>>(
            'list_source_scripts',
            { dir: legacyDir },
          )
          for (const sc of legacy) {
            if (!sc?.code?.trim()) continue
            await bridge.importSourceText(sc.name.replace(/\.js$/i, ''), sc.code)
          }
        } catch { /* 老目录读不出来就跳过：脚本还在老地方躺着，用户能自己再导一次 */ }
        void settings.set(KEYS.sourcesDir, '')
      }
      if (defDir) {
        const off = await settings.get<string[]>(KEYS.sourcesOff)
        if (off?.length) sourceManager.setDisabled(off)
        void sourceManager.loadAll([defDir]).catch(() => {})
      }

      // 增量刷新不阻塞 UI（有曲库时）
      const existing = cleanLibrary(await bridge.getTracks().catch(() => [] as LocalTrack[]))
      const savedVer = await settings.get<string>(KEYS.scanVersion)
      const needFullRescan = savedVer !== SCAN_VERSION
      if (existing.length) {
        setLibrary(existing)
        setLibraryVersion(v => v + 1)
        // 扫描规则升级过：跑一次全量，把旧规则收进来的录音/假音频清掉
        void bridge.scanMusic(scope ?? 'fast', [], !needFullRescan).then(async () => {
          const tracks = cleanLibrary(await bridge.getTracks())
          setLibrary(tracks)
          setLibraryVersion(v => v + 1)
          if (needFullRescan) void settings.set(KEYS.scanVersion, SCAN_VERSION)
        }).catch(() => {})
      }

      /*
       * 安卓：首次启动（或曲库还空着）自动扫一遍系统媒体库。
       *
       * 桌面端是「选文件夹再扫」，所以空曲库让你自己点一下是合理的；
       * 手机上没人会去「选目录」，装完打开就该看到歌——不扫等于一进来就是空的。
       * 放在非阻塞分支里，扫描期间界面照常可用。
       */
      if (isAndroid && !existing.length) {
        void bridge.scanMusic('fast', [], false).then(async () => {
          const tracks = cleanLibrary(await bridge.getTracks())
          setLibrary(tracks)
          setLibraryVersion(v => v + 1)
          setLastScanAt(Date.now())
          void settings.set(KEYS.scanVersion, SCAN_VERSION)
          void settings.set(KEYS.lastScanAt, Date.now())
        }).catch(() => { /* 没给权限就等用户自己授权后再扫 */ })
      }

      const last = await settings.get<number>(KEYS.lastScanAt)
      if (last) setLastScanAt(last)

      /*
       * 恢复队列（顺序即真相）+ 循环模式；同时恢复「上次在听哪首、播到哪」。
       *
       * 三条来源依次兜底，缺一不可：
       *   1. 曲库 map —— 本地文件，以库里的最新标签为准；
       *   2. 队列快照 —— 在线曲目（online:平台:id）根本不在本地曲库里，
       *      重启后只能靠这份完整数据还原；
       *   3. 在线注册表 —— 老版本只存了 id，从搜过的歌里重新捞回来。
       * 以前只有第 1 条：一整条在线队列会被 filter 成空数组，用户看到的就是
       * 「每次打开播放列表都是空的」。
       */
      const qids = await settings.get<string[]>(KEYS.queueIds)
      const qSnap = await settings.get<LocalTrack[]>(KEYS.queueTracks)
      const savedRepeat = await settings.get<RepeatMode>(KEYS.repeat)
      const ids = qids?.length ? qids : (qSnap ?? []).map(t => t.id)
      if (ids.length) {
        const all = existing.length ? existing : await bridge.getTracks()
        const map = new Map(all.map(t => [t.id, t]))
        const snap = new Map((qSnap ?? []).map(t => [t.id, t]))
        // 注册表是异步从存档读的：只要有一首还得靠它（或要拿它补封面），就先等它读完
        if (ids.some(id => {
          const t = map.get(id) ?? snap.get(id)
          if (!t) return true
          return !t.cover && id.startsWith('online:')
        })) {
          await ensureRegistry().catch(() => { /* 读不出来就当没有，别阻塞启动 */ })
        }
        const tracks = ids
          .map(id => map.get(id) ?? snap.get(id) ?? trackOfId(id))
          /* 旧版误落盘的缓存副本（`online_平台_id.mp3`）不是歌：留在队列里就永远存盘，
             播放条上一直挂着文件名当曲名（见 isCacheCopyTrack 的注释） */
          .filter((t): t is LocalTrack => (t ? !isCacheCopyTrack(t) : false))
          /*
           * 在线曲目的封面**不进队列快照**（快照存的是当时的 LocalTrack，cover 是 null），
           * 只存在在线注册表里。老版本没做这一步，于是每次重启后播出来的歌
           * 都是「黑胶标签一片渐变 + 一个音符图标」——用户说的「每次启动之后
           * 好像都没有专辑封面」就是这里。注册表里现成有 img，不用重新搜。
           */
          .map(t => {
            if (t.cover || !t.id.startsWith('online:')) return t
            const img = songOf(t.id)?.img
            return img ? { ...t, cover: img } : t
          })
        if (tracks.length) {
          /*
           * 过滤掉坏条目之后立刻回写存档。
           *
           * 不回写的话，那份含着 6 条 `online_xxx` 的旧快照会一直躺在存储里：
           * 每次启动都要再过滤一遍（无害，但白做），而且用户在「清缓存」之前
           * 永远看不到它消失。
           */
          if (tracks.length !== ids.length) {
            void settings.set(KEYS.queueIds, tracks.map(t => t.id))
            void settings.set(KEYS.queueTracks, tracks)
          }
          const lastId = await settings.get<string>(KEYS.lastTrackId)
          let idx = lastId ? tracks.findIndex(t => t.id === lastId) : -1
          /*
           * 上一次应用在前台写的 `lastTrackId` 可能落后于后台原生播放进度：
           * iOS 锁屏/后台自动切歌后 JS 冻住，队列下标还停在“没那么简单”，
           * 而原生音频线程已经把 `resume.json` 更新到后面真正在唱的那首。
           * 所以恢复下标不能只看 `lastTrackId`：先用原生活跃状态，其次用
           * 断点快照里的 index（校验同一队列里的时长），最后才回退旧存档。
           */
          const live = await bridge.playerState().catch(() => null)
          const liveReady = bridge.isNative && !!live && live.index >= 0
            && (live.duration > 0 || !!live.trackPath)
          const liveIdx = live && live.index >= 0 && live.index < tracks.length ? live.index : idx
          const snap = liveReady ? null : await bridge.resumeState().catch(() => null)
          const snapFresh = !!snap && Number.isFinite(snap.at) && Date.now() - snap.at < 30 * 60_000
          const snapIdx = snap && typeof snap.index === 'number' && Number.isInteger(snap.index)
            ? snap.index
            : -1
          const snapTrack = snapFresh && snapIdx >= 0 && snapIdx < tracks.length ? tracks[snapIdx] : null
          const snapDur = snap && typeof snap.dur === 'number' ? snap.dur : 0
          const snapIndexOk = !!snapTrack && (
            snapDur <= 0
            || !(snapTrack.duration && snapTrack.duration > 0)
            || Math.abs((snapTrack.duration || 0) - snapDur) <= 3
          )
          let snapAdopted = false
          if (liveReady) {
            if (liveIdx >= 0) idx = liveIdx
          } else if (snapFresh && snapIndexOk && snapIdx >= 0) {
            if (snapIdx !== idx) snapAdopted = true
            idx = snapIdx
          }
          if (idx >= 0) lastPlayedIndex.current = idx // 阻止 effect 自动开播
          const repeat: RepeatMode = savedRepeat === 'one' || savedRepeat === 'shuffle' ? savedRepeat : 'sequence'
          setQueueState(q => ({
            ...q,
            queue: tracks,
            index: idx >= 0 ? idx : -1,
            repeat,
            order: tracks.map(t => t.id),
          }))

          if (idx >= 0) {
            const t = tracks[idx]
            const dur = t.duration || 0
            /* 恢复下标可能比前端旧存档更靠后（后台原生切歌），回写一份免得下次又落后 */
            void settings.set(KEYS.lastTrackId, t.id)
            void settings.set(KEYS.lastTrackLabel, `${t.title} · ${t.artist}`)
            /*
             * 先问原生：那边是不是还挂着一个活的音源？
             *
             * 安卓上「切后台听歌 → 过一阵再切回来」，系统回收的是**后台的
             * Activity**（前台服务不受影响，声音一直没断）。再进来时是全新的
             * WebView，前端从零挂载一遍。如果这里照冷启动的路走，`startLoad`
             * 第一件事就是 `pause()`（换歌前的静音），接着按
             * `autoplay = wasPlaying && autoResume` 决定播不播——而
             * 「启动时接着播放」（`player.autoResume`）默认是关的。于是
             * 用户看到的就是「打开前还在唱，一打开就停了」。
             *
             * 桌面端没有这个场景：关窗只是收进托盘，页面根本不重载。
             *
             * 判据只看原生：时长读出来过（> 0）或挂着一个源，就说明那边有
             * 个 prepared 的实例。哪怕此刻是暂停态也不该重新取链——用户离开
             * 时是什么样，回来就该是什么样。冷启动时 `player_state` 回的是
             * 空快照（0 / null / -1），这里自然落到下面的正常恢复。
             */
            if (liveReady) {
              /*
               * 留一行痕迹：安卓上没有它，「页面被系统回收后重挂」和「正常冷启动」
               * 从界面上根本分不出来，下次再有人报「打开就停」只能靠猜。
               * 桌面写进 app.log，安卓进 logcat（ShuyinJS）。
               */
              diag('player.resume.takeover', {
                index: liveIdx, playing: !!live.playing, position: live.position, duration: live.duration,
              })
              const lt = tracks[liveIdx] ?? t
              restored.current = true
              resumePos.current = 0
              loadedRef.current = trackKey(lt)
              {
                const heldSrc = nativeSrcOf(live as LiveProbe)
                nativeSrc.current = heldSrc ? { key: trackKey(lt), src: heldSrc } : null
              }
              loadExpect.current = lt.duration || live.duration || 0
              curLoad.current = { track: lt, index: liveIdx }
              lastPlayedIndex.current = liveIdx
              // 后台用通知切过歌：原生手里的下标已经变了，队列跟着对齐
              if (liveIdx !== idx) setQueueState(q => (q.index === liveIdx ? q : { ...q, index: liveIdx }))
              setSnapshot(s => ({
                ...s,
                playing: !!live.playing,
                position: live.position || 0,
                duration: live.duration || lt.duration || 0,
              }))
            } else {
              const saved = await settings.get<number>(KEYS.lastPosition)
              let pos = typeof saved === 'number' && Number.isFinite(saved) && saved > 0 ? saved : 0
              // 上次是听着看着就退出的：进度停在结尾附近没有意义，下次从头开始
              if (dur > 0 && pos > dur - 3) pos = 0
              /*
               * **原生断点优先于前端存档。**
               *
               * 前端这条 `lastPosition` 只在它自己跑到的时候才写；进程被 iOS
               * 回收那一瞬间它通常已经冻住了，留下的是几秒前、甚至上一首的旧值
               * （用户报的「又重新加载这首歌，从头开始播放」）。原生音频线程每 3 秒
               * 落一份快照（Rust `resume.rs`），正好是「被杀的最后一刻」。
               *
               * 下标已经按上面的规则对齐过：队列里同一位置 + 时长 ±3 秒成立才用
               * 它的位置/播放态；下标对不上就只留等网/自愈标，不拿错歌的位置。
               */
              let snapPlaying = false
              /*
               * 断网等待 / 整轮全废标：
               *
               * 原生取链被按断网处理、停在原地等网（`netWait`），或整轮取链
               * 全废、非用户暂停（`stalled`）——见 resume.rs。进程被 iOS 回收
               * 之后快照的 playing 必然是 false（停原地本来就没声），老逻辑就
               * 恢复成暂停态，用户得手动按一下播放。可这不是他按的暂停，他要的
               * 是「网回来接着放」；用户真正按过暂停原生会当场把标清掉
               * （`Cmd::Pause { hold: true }`），不会误续。
               *
               * **这两个标不受 `sameSong` / `sane` 门槛牵连**：2026-12-18 日志里
               * 快照还是旧歌 idx=19（dur=331/pos=328.65），而队列已经被「下一曲」
               * 推到 idx=20（dur=267）。旧判据 `sameSong=|331-267|<=3` 为假，
               * 把 `netWait` 一并丢掉了（restore 日志 `snapNetWait:false`）——
               * 位置当然不能拿来用（不是同一首），但「刚才在等网/整轮废」是
               * 全局事实，跟这首歌能不能续进度是两件事。
               */
              let snapNetWait = false
              let snapSame = false
              if (snapFresh) {
                const sameSong = snapIdx >= 0
                  ? snapIdx === idx
                  : Math.abs((snap.dur || 0) - dur) <= 3
                const sane = snap.pos > 1 && (dur <= 0 || snap.pos < dur - 1)
                snapSame = sameSong
                if (sameSong && sane) pos = snap.pos
                else if (snapAdopted) pos = 0
                snapPlaying = sameSong && !!snap.playing
                snapNetWait = !!snap.netWait || !!snap.stalled
              }
              diag('player.resume.restore', {
                index: idx, dur, hadNative: !!live && live.index >= 0,
                nativeDur: live?.duration ?? 0, nativePlaying: !!live?.playing,
                snapPos: snap?.pos ?? -1, snapAt: snap?.at ?? 0, snapIdx: snap?.index ?? -1,
                snapDur, snapSame, snapPlaying, snapNetWait, snapAdopted,
              })
              const wasPlaying = snapPlaying || snapNetWait || !!(await settings.get<boolean>(KEYS.wasPlaying))
              const autoResume = !!(await settings.get<boolean>(KEYS.autoResume))
              /*
               * `snapNetWait` 是「系统回收进程时它正在等网/正在自愈」——用户从没
               * 按过暂停，不能让他回来面对一个暂停态、还得手动点播放（这正是
               * 「播一会儿就暂停」的最后一环）。所以这一种**不受 autoResume
               * 开关门槛限制**；普通退出/重启恢复仍按 `wasPlaying && autoResume`。
               */
              const autoplay = snapNetWait || (wasPlaying && autoResume)
              restored.current = true
              resumePos.current = pos
              /*
               * `playing` **不能**拿 `autoplay` 当代言。
               *
               * `autoplay` 只是「等会儿加载完就播」的意图，这一刻原生手上连播放器都
               * 还没有（`playerState().trackPath` 是空的）。把界面写成「正在播」，用户
               * 就会看到暂停图标、听到没有声音；他点一下想暂停，前端按「我这边在播」
               * 发一条 `pause` 给一个空服务 —— **点了完全没有反应**，再点还是一样。
               * 真实状态一律等 `player://state` 推上来（第一帧就会到）。
               */
              setSnapshot(s => ({ ...s, position: pos, duration: dur, playing: false }))
              // 只有时长可信（>5s）的曲目才在启动时预加载：
              // 0 时长多半是残缺/损坏文件，开机去解码会拉出一串报错。
              if (dur > 5) {
                /*
                 * 这里**不要**自己写 `loadedRef`：那个标记的含义是「原生侧确实拉着
                 * 这首歌的音源」，而此刻只是「发出了一次加载请求」——在线曲目还要
                 * 取链、探活，网络没就绪就会失败。抢先把标记写上，之后点播放只会走
                 * `resume()`，落到一个空的服务里什么都不发生（华为真机上就是这样
                 * 「点播放没反应」）。交给 `startLoad` 在真正成功那一刻去写。
                 */
                resumePos.current = 0
                startLoad(t, idx, { startAt: pos, autoplay, restore: true, why: 'restore' })
              } else {
                lazyRestored.current = true
              }
            }
          }
        }
      }

      const st = await bridge.playerState()
      /*
       * 服务被系统回收、进程被重建之后，原生那边**没有任何播放器**，
       * 但前端 `loadedRef` 记的是「我让它加载过」——两边不一致。
       *
       * 不一致的后果用户已经报过两次：「点了播放没反应」（命令落到空处），
       * 「点了暂停一会儿又自己播」（原生没有播放器时把命令退回前端 = 一记切换）。
       * `trackPath` 为空就是「原生手上没东西」的铁证，据此把 `loadedRef` 清掉，
       * 下一次点播放就会老老实实走 `startLoad` 重新加载。
       */
      if (!st.trackPath) loadedRef.current = ''
      // 已从存档恢复：Rust 那边的加载命令还在通道里排队，此刻读到的 0:00 不能回写 UI
      if (!restored.current) {
        setSnapshot(s => ({ ...s, playing: st.playing, position: st.position, duration: st.duration }))
      }
      hydrated.current = true
      setReady(true)

      unsubs.push(bridge.onPlayerEvent(({ payload }) => {
        const p = payload as PlayerSnapshot & {
          ended?: boolean; error?: string | null; seeking?: boolean
          sleep?: number; sleep_track?: boolean
          /** 原生手里「下一首预告表」还剩几首（见 PlaybackService.push） */
          pf?: number
          /**
           * 原生**当前装着**的是第几首。
           *
           * 曲末这一帧不能少了它：relay 接歌会先把它推到新歌，`ended` 随后才到，
           * 只看 `ended` 会多跳一首（见下面 ended 分支的注释）。
           */
          index?: number
        }
        /*
         * 定时关闭的剩余时间：只在**真的变了**的时候写 state。
         *
         * 每秒一帧，而 `snapshot` 那条路本来就每 250ms 变一次；但 `sleep` 变化会
         * 单独触发一次 context 更新，所以「没设定时器」（=0）时必须原样返回旧对象，
         * 否则整个应用每秒白白重渲染一次。
         */
        {
          const remain = typeof p.sleep === 'number' ? p.sleep : 0
          const track = !!p.sleep_track
          const on = remain > 0 || track
          setSleepState(prev => (
            prev.on === on && prev.track === track && prev.remain === remain
              ? prev
              : { on, track, remain }
          ))
        }
        /*
         * 加载结束判定：出声了 / 解码器报出了正确的时长（暂停态起播也算加载完了）/ 报错。
         * 不能只看 `duration > 0`：`Cmd::Play` 在换歌时并不清零时长，
         * 上一首的 3:12 会立刻把转圈关掉。
         */
        const frameSrc = nativeSrcOf(p as unknown as LiveProbe)
        /*
         * 原生这一帧没挂任何音源（被 stop / 还没 open）：前端记的那条下发源作废。
         * 否则之后 `nativeHolds` 会一直拿一条已经不存在的源去比对。
         */
        if (!frameSrc) nativeSrc.current = null
        if (loadingRef.current) {
          const expect = loadExpect.current
          /*
           * 这一帧报的是不是我在等的那首。老原生不发 `index`（undefined）时按
           * 「是」处理——宁可退回旧行为，也不能让转圈永远停不下来。
           */
          const idx = (p as { index?: number }).index
          /*
           * **帧里的音源也得是这一轮要加载的那条**（2026-12-27 华为日志）。
           *
           * 队列换了 / 列表里点了同一位置上的另一首时，旧歌那一帧的 `index`
           * 和新歌一样（0 → 0），时长也可能刚好接近（196 vs 195）——只比 index
           * 和时长会把上一首的帧当成「新歌已经准备好了」，转圈提前收掉，用户再点
           * 播放就落进「取消加载」分支，歌一直起不来。
           * 这一轮下发的源还没到原生手里（取链还在飞）时，`nativeSrc` 记的还是
           * 上一首的 key：这时帧里的源一定对不上，按「不是这一首」处理。
           */
          const held = nativeSrc.current
          const here = curLoad.current
          const srcOk = !held || !frameSrc
            ? true
            : held.key === (here ? trackKey(here.track) : '') && frameSrc === held.src
          const sameTrack = (loadIndex.current == null || typeof idx !== 'number' || idx === loadIndex.current) && srcOk
          const durOk = sameTrack && p.duration > 0 && (expect <= 1 || Math.abs(p.duration - expect) < 2)
          if ((p.playing && sameTrack) || durOk || p.error) {
            stopLoading()
          } else if (p.playing && srcOk && typeof idx === 'number' && performance.now() - loadAt.current > 2000) {
            /*
             * 「确实在响，但报的下标和我在等的不是同一个」——不能再转下去了。
             *
             * iOS 上出现过这个形状（2026-11-24：「歌已经开始，还显示加载中，
             * 过一会才正常」）：音频早就在放，可 `index` 和我们这一轮记的
             * 对不上（队列被重排 / 原生那边的下标比前端慢一次），于是
             * `playing && sameTrack` 永远不成立，只能等 15 秒那条兜底把转圈收掉
             * ——用户看到的就是「明明响了一首，按钮上还在转」。
             *
             * 两秒是给「上一首还在收尾、新的一首还没接上」那段留的余量；
             * 过了两秒还在响，就认定加载已经完成，顺便把两边的下标对齐，
             * 后面「试听识别 / 已加载」那些判据才跟着对上。
             */
            void bridge.trace(`load idx 不一致：等 ${loadIndex.current} 报 ${idx}，按已在播收尾`)
            loadIndex.current = idx
            stopLoading()
          }
        }
        /*
         * 「取链中」不能比声音活得久。
         *
         * 取链结果里那次 `setOnlineBusy(false)` 带 seq 校验：连点两首时，前一首的回调
         * 会被判定为过期而直接 return，它负责清的标记就没人清了。表现是
         * 「歌已经在放、进度条在走，播放条上却一直挂着『取链中…／正在解析播放地址…』」
         * （用户截图反馈，2026-10）。加载已经结束（`loadingRef` 为 false）而音频真的在响，
         * 就说明取链早已完成——这时候把标记收掉，用函数式更新读当前值，不引入新的依赖。
         */
        if (!loadingRef.current && p.playing) {
          setOnlineBusy(b => (b ? false : b))
        }
        /*
         * 「只有 30 秒」：平台对没版权 / VIP 的歌只回一段试听。
         *
         * 取链时那一道探活经常读不出时长（分块传输、没有 Content-Length，
         * 16KB 头里也没有 Xing/moov），所以拦不住；这一段只有等原生真正解码出来
         * 才知道——解码器报的长度就是这条音频的真身（安卓直接读 MediaPlayer.duration）。
         * 比平台标的短一大截，就当这一家不行：换平台重来，别让用户听完 30 秒
         * 被莫名其妙换歌（2026-11-01 反馈）。
         */
        /*
         * 原生自己接上了下一首。
         *
         * 息屏时 JS 会被系统摁住，`ended` 推过来也没人处理（用户听到的就是
         * 「切歌期间停掉、亮屏又接着播」）。现在原生手里有前端事先递过去的
         * 直链，放完自己接，并把「我现在是第几首」写进每一帧状态。
         *
         * 对齐的实现在 `syncNativeIndexRef`（见上面那处赋值）：事件流和看门狗
         * 共用同一份，避免两边对「怎么对齐」有不同理解。
         */
        /*
         * 原生报的就是用户点的那一首：点名兑现，挡箭牌撤掉（见 `pendingIndex`）。
         * `p.error` 也算兑现——这一首原生明确说加载失败，再挡住对齐只会让
         * 「失败后自己接下一首」那条路迟迟对不上号。
         */
        {
          const pi = pendingIndex.current
          const fidx = (p as { index?: number }).index
          if (pi != null && (fidx === pi || p.error)) pendingIndex.current = null
        }
        syncNativeIndexRef.current(p as { auto?: unknown; relayed?: unknown })
        if (curOnlineRef.current && p.duration > 5) {
          const expect = loadExpect.current
          const here = curLoad.current
          const sameTrack = here && (p as { index?: number }).index === here.index
          /*
           * `p.playing` 这道闸是必须的：这一支会把同一首歌**从 0 重新加载**，
           * 而它挂在每 250ms 一帧的状态流上。用户按了暂停、播放器停在 20 秒，
           * 帧还在来 —— 于是「试听识别」替他又发起一轮加载，取链几秒后
           * `autoplay` 把声音放出来，用户听到的就是「暂停了，过几秒自己又响」。
           * 只有真的在出声时才值得判断「这是不是试听版」。
           */
          if (here && sameTrack && p.playing && expect >= 90 && p.duration < expect * 0.6 && expect - p.duration >= 40) {
            const k = trackKey(here.track)
            if (trialRetry.current.key !== k) trialRetry.current = { key: k, n: 0 }
            if (trialRetry.current.n < 2) {
              trialRetry.current.n += 1
              trialSkip.current = { key: k, platform: lastPlatform.current }
              startLoad(here.track, here.index, { startAt: 0, why: 'trial' })
            } else if (trialRetry.current.n === 2) {
              /* 只提示一次：这段 state 每 250ms 推一帧，不设闸会重复写同一个值 */
              trialRetry.current.n = 3
              setLastError(
                `「${here.track.title}」各平台都只提供 ${Math.round(p.duration)} 秒试听`
                + '，会员账号才能听完整版',
              )
            }
            return
          }
        }
        if (lazyRestored.current) {
          // Rust 侧还没加载音频（恢复出来的是时长未知的曲目）：
          // 只同步音量，别让空转的 0:00 / 0:00 覆盖掉恢复出来的进度
          setSnapshot(s => ({ ...s, volume: p.volume }))
          if (p.error) setTrackError(p.error)
          return
        }
        /* 帧里的时长默认作数；切歌闸门期间会被换成新歌的（见下） */
        let durShown = p.duration
        if (!scrubRef.current) {
          /*
           * seek 之后的位置：三个信号一起判。
           *   · Rust 的 `seeking` —— 命令还在队列里 / 音频线程正在重开解码器，位置一定是旧值
           *   · 位置是否已经追上目标（±1.5s）
           *   · 兜底超时 —— 真的卡住了也不能让进度条永远停在你点的地方
           * 以前只有「超时 1.5s」这一条，在线曲目重开 Range 请求常常超过 1.5s，
           * 于是先弹回原处、再跳回来——就是用户说的「进度条跳回原本的位置」。
           */
          const guard = seekGuard.current
          let pos = p.position
          if (guard) {
            const near = Math.abs(p.position - guard.target) <= 1.5
            if (near) {
              seekGuard.current = null
            } else if (p.seeking || performance.now() < guard.until) {
              pos = guard.target
            } else {
              seekGuard.current = null
            }
          }
          /*
           * 切歌闸门（见 posGate）：原生报出这一首之前，帧里的 position 全是上一首的旧账。
           *
           * 两种情形要分开：
           *   · 用户此刻在拖进度（`seekGuard` 还在）—— 那是他主动要的位置，闸门让路；
           *   · 否则一律压成 0，**把「从中间开始播」的地基也一起拆掉**：
           *     `salvage` 重试是按 `snapshot.position` 续播的，这里的值干净了，
           *     失败换源重试就是从 0 起，不会再接着上一首的 1:30 往下唱。
           */
          if (!seekGuard.current) {
            const pg = posGate.current
            if (pg.until > Date.now()) {
              /*
               * 只认「下标对上 **且** 位置已经从头起」两条同时成立。
               *
               * 只比下标不够：安卓的 `index` 在 `setQueue`/`play` 那一刻就换成了新歌，
               * 而真正换源还要等解码器重开——这段里帧里的 index 是新的、position
               * 还是上一首的 85 秒（真机抓过 `state=2 position=85000`）。
               * 照 index 就解除，等于闸门从没关过。
               */
              if (p.index === pg.index && p.position < 5) {
                /* 原生认下这一首、而且是从头起的：位置从此它说了算 */
                posGate.current = { index: -1, until: 0 }
                pos = p.position
              } else {
                pos = 0
                /*
                 * 时长同理：这一帧的 `duration` 还是上一首的，照着它画进度条，
                 * 新歌第 3 秒会显示成「已播 3/230」里那个 230 是别人的。
                 * 用 `startLoad` 写进去的新歌时长顶住，等原生认账再交回去。
                 */
                durShown = snapRef.current.duration
              }
            } else if (pg.until !== 0) {
              /* 超时没兑现：别把进度条永久钉在 0 */
              posGate.current = { index: -1, until: 0 }
            }
          }
          /*
           * **手指还在屏幕上就别推位置了。**
           *
           * `snapshot` 是**整个应用**共用的上下文：位置一变，`Ctx.Provider` 的 value
           * 就是新对象，于是播放条、页头、搜索页、歌单详情里那几百行全都重渲染一遍。
           * 平时 250ms 一帧无所谓，可用户正在滑一个长歌单时，每 250ms 插一次全树
           * diff，渲染线程一排队，手指感受到的就是**一格一格地卡**（用户 2026-11-15：
           * 「歌单里面快速滑动感觉会一卡一卡的」）。
           *
           * 位置只喂进度条，而进度条这会儿不在视野里（在滑列表），跳过它完全看不出来；
           * 播放态 / 时长 / 缓冲这些「变了要马上反映」的字段照旧提交。
           */
          if (userActive(400)) {
            commitSnapshot({ ...snapRef.current, playing: settlePlaying(p.playing), duration: durShown, volume: p.volume, buffered: p.buffered ?? 0 })
          } else {
            commitSnapshot({ ...snapRef.current, playing: settlePlaying(p.playing), position: pos, duration: durShown, volume: p.volume, buffered: p.buffered ?? 0 })
          }
        } else {
          commitSnapshot({ ...snapRef.current, playing: settlePlaying(p.playing), duration: durShown, volume: p.volume, buffered: p.buffered ?? 0 })
        }
        /*
         * 播放失败：**弹提示之外，必须有人接着往下走**。
         *
         * 这是「音乐播不好，功能再多也没用」那条反馈的核心：原生说这一首加载
         * 失败（解码不了 / 403 防盗链 / 直链过期 / 拉流中断）之后，前端以前只把
         * 文案贴到界面上，然后就什么都不做了——歌停在那儿，用户得自己点下一首。
         * 三端都这样（Rust 的 `error` 与安卓的 `errorText` 走的是同一个字段）。
         *
         * 现在交给 `salvage`：先按当前进度重载一次（绕过缓存，坏的可能恰恰是
         * 落盘的那份），还不行就跳下一首。
         */
        /*
         * 原生把这一首放起来了：那条失败提示作废。
         *
         * 救火有两条独立的路同时开跑：前端 `salvage` 重载失败后把「加载失败」
         * 贴到歌词位，而原生 `relay_retry_later` 十几秒后自己把同一首接上了。
         * 用户看到的就是「歌在响，播放条上写着加载失败」（2026-12-09 截图）。
         *
         * 这条提示只描述「这一首现在能不能听」——声音来了，它就该走。
         * 判下标的理由和上面那段一样：换歌窗口里 `p.playing` 可能还是上一首的。
         */
        if (p.playing && !p.error) {
          const here = curLoad.current
          const idxNow = (p as { index?: number }).index
          if (here && (idxNow === undefined || idxNow === here.index)) {
            setTrackError(v => (v ? null : v))
          }
        }
        if (p.error) {
          setTrackError(p.error)
          const at = typeof p.index === 'number' ? p.index : -1
          /*
           * 报错的是不是「我正在等的这首」。
           *
           * 换歌窗口里，上一首的失败帧会在新歌已经开始加载之后才到（Rust 那边
           * 用户点的那首失败时会把下标清成 -1，安卓则可能还报着旧下标）。
           * 拿旧歌的错误去救新歌，等于把刚点的那首白重载一遍。
           */
          let here = curLoad.current
          let stale = !!here && at >= 0 && at !== here.index
          /*
           * **原生自己接上的那首失败了，前端也要接手。**
           *
           * 曲终自动接歌（预告表 / relay）走的是原生，前端从来没为它调过
           * `startLoad`——`curLoad` 还停在上一首，于是这条报错会被判成
           * 「上一首的迟到错误」直接丢掉。结果只剩原生「跳下一首」一条路：
           * 提示音那种**换个源就能放**的情况也被白白跳过（2026-12-03 反馈）。
           *
           * 队列高亮的就是第 `at` 首（state 帧已经对齐过）时，认下来，
           * 交给 `salvage` 换源。
           */
          if (stale && at >= 0 && queueRef.current.index === at) {
            const t = queueRef.current.queue[at]
            if (t) {
              here = { track: t, index: at }
              curLoad.current = here
              stale = false
              void bridge.trace(`err adopt idx=${at} 「${t.title}」原生接的这首失败，前端接手`)
            }
          }
          /*
           * 还在出声、位置也在走：这是「缓冲中 / 原生自己在重试」。
           *
           * 安卓断网时会把 `errorText` 写成「网络中断，恢复后自动继续播放」，
           * 但播放器本身还在 NetTolerantPolicy 的窗口里重试（`wantPlay` 保持
           * true）。这时候前端要是急着重载，反而把一次可能自愈的抖动变成
           * 「歌断了、重新取链、再断」。**能自己扛的就别插手。**
           */
          const rolling = p.playing && p.position > 1
          const netish = /网络|超时|中断|连接|timeout|connection|network/i.test(p.error)
          if (here && !stale && !autoCancel.current) {
            const k = trackKey(here.track)
            const text = p.error
            const now = Date.now()
            const seen = errSeen.current
            /*
             * 去重：安卓的 `errorText` 是**持久字段**，在新的 prepare 之前每 250ms
             * 都会重复出现。不挡的话第一帧就开始救、第二帧就判「救不活」跳走了。
             */
            if (seen.key !== k || seen.text !== text || now - seen.at > 4000) {
              errSeen.current = { key: k, text, at: now }
              /*
               * 安卓原生说「网络中断，恢复后自动继续播放」：播放器还挂着 wantPlay 在等网，
               * 网回来自己会续播（netWatch / 重试探活 / 回前台立刻重开）。这里只贴提示，
               * **不换源、不跳歌、不记 failRetry**——跳走会和原生续播抢方向盘，
               * 正是「后台放久了歌自己跳没」的来源。
               */
              const netWait = /网络中断，恢复后自动继续播放/.test(text)
              if (netWait) {
                noteNetworkWeak()
                void bridge.trace(`err net-wait idx=${here.index} 等网络恢复`)
              } else if (netish && rolling) {
                /* 还在响：让原生自己扛过这一波 */
                void bridge.trace(`err net-rolling idx=${here.index}`)
              } else if (netish) {
                /*
                 * 真断了（已经没声）：**换源救不了，是网没了**。
                 *
                 * 记住这一首等网络回来自动重来（`failRetry` + `netBack`），
                 * 同时跳到下一首——播放列表里很可能有缓存过 / 本地的歌，
                 * 不能因为一首在线歌没网就让整队停在这儿。
                 *
                 * 顺便给缓存淘汰挂个「现在网不好」的标记：这时候缓存是
                 * 唯一的歌源，不能一边听着缓存一边把缓存削掉。
                 */
                noteNetworkWeak()
                failRetry.current = { track: here.track, index: here.index, at: Date.now(), n: 0 }
                deadKeys.current.add(k)
                void bridge.trace(`err net idx=${here.index} → skip`)
                skipToPlayableRef.current?.(here.index, 'net-err')
              } else {
                void bridge.trace(`err idx=${here.index} rescue=${rescue.current.key === k ? rescue.current.n : 0} msg=${text.slice(0, 50)}`)
                salvageRef.current?.(`native:${text.slice(0, 30)}`)
              }
            }
          }
        }
        if (p.ended) {
          /*
           * **先确认这一帧的 ended 说的是「当前这首」。**
           *
           * 原生 relay 接歌的瞬间会先把 `index` 推到新歌，上一首的 `end` 事件随后才到，
           * 于是这一帧是「新下标 + 旧位置」的混合体。2026-12-02 22:00 的日志就是：
           *
           *   end idx=24 pos=180.82/180.00   ← 24=刚接上的牡丹亭，180 秒是九九女儿红
           *   trace load ep=8 idx=0 why=next ← 前端照着 24 又跳一首，牡丹亭一秒没播
           *
           * 用户听到的就是「自动接上的那首直接没了 / 上一首没播完」。
           * 只要原生报的下标不是前端认为在播的那首，就说明已经接上了，这一帧丢弃。
           */
          const at = p.index
          const cur = queueRef.current.index
          /*
           * 原生比界面靠后一大截（后台自己接歌走远了）：这一帧的 `ended` 就是
           * 它刚放完的那首，先把队列追上去，再照常接下一首。
           * 追不上就会出现「打开 App 往回跳几首」——见 `tailCatchUpIndex` 的注释。
           */
          const up = typeof at === 'number' && at !== cur ? tailCatchUpIndex(queueRef.current, p) : null
          if (up != null) {
            const t0 = queueRef.current.queue[up]
            void bridge.trace(`ended 追平 at=${up} cur=${cur} 「${t0?.title ?? ''}」`)
            lastPlayedIndex.current = up
            loadedRef.current = t0 ? trackKey(t0) : loadedRef.current
            queueRef.current = { ...queueRef.current, index: up }
            setQueueState(s => (s.index === up ? s : { ...s, index: up }))
          }
          /*
           * **短曲终 = 流被截断，不是这首放完了。**
           *
           * 2026-12-04 日志：`end idx=1 pos=21.57/178.20`——元数据 178 秒的歌在
           * 21 秒处报 EOF（拉流中途断开时 rodio 会当成自然结束）。照常规 advance
           * 就是用户说的「播放一半突然停了，接着就跳下一首」。这里交给 salvage：
           * 换源、从断点续播；同一条链换两次都短才认命跳走。
           */
          const dur = p.duration || 0
          const posS = p.position || 0
          let shortHandled = false
          if (up == null && dur > 45 && posS > 3 && posS < dur - 15) {
            const t0 = queueRef.current.queue[queueRef.current.index]
            const k = t0 ? trackKey(t0) : ''
            const g = shortEnd.current
            const n = g.key === k ? g.n + 1 : 1
            shortEnd.current = { key: k, n }
            if (n <= 2) {
              void bridge.trace(
                `end short pos=${posS.toFixed(1)}/${dur.toFixed(1)} n=${n} -> 换源续播`,
              )
              salvageRef.current?.(`short-end:${n}`)
              shortHandled = true
            }
          }
          if (shortHandled) {
            /* 已经交给 salvage，不要再 advance（否则续播和下一首打架） */
          } else if (typeof at === 'number' && at >= 0 && up == null && at !== cur) {
            void bridge.trace(`ended ignored at=${at} cur=${cur}`)
          } else {
            /*
             * 放完自动接下一首：**副作用放在 updater 外面**（同 commitQueue 的注释）。
             * `p.ended` 是原生每一帧都可能带着的标志，updater 一旦被 React 重放，
             * 就会多接一首、多一次「换歌前的静音」。
             */
            const n = advance(queueRef.current)
            if (!n) {
              void bridge.stop()
            } else {
              const { event: _e, ...rest } = n
              const t = rest.queue[rest.index]
              if (t) {
                lastPlayedIndex.current = rest.index
                loadedRef.current = trackKey(t)
                commitQueue(rest)
                startLoad(t, rest.index, { why: 'ended' })
              }
            }
          }
        }
        /*
         * **凭空了就补预告表——用状态帧驱动，不用 setTimeout。**
         *
         * 这条链路存在的唯一理由是「熄屏后 WebView 的定时器会被节流到分钟级」：
         * `prefetchTimer` 那一版在后台几乎不跑，在线歌的预告表于是越来越短，
         * 原生放完手里那两首就停在曲末（用户看到的「在线歌单放一段时间就停」）。
         * 缓存歌不受影响——它们进表时不需要取链，一次 `setPrefetch` 就能撑到底。
         *
         * 每一帧状态都是原生 `evaluateJavascript` 推过来的，**不受定时器节流影响**，
         * 所以「表空了」这件事在任何时候都能被看见。12 秒防抖只是避免连续取链
         * 把平台打出限流（那反而会让失败率更高）。
         *
         * 平台守卫必须加：桌面/iOS 的快照现在也带 `pf` 字段（iOS 2026-11-24 补的），
         * 桌面没有「后台冻 JS」这回事，表空了按队列变化那条 effect 重算就够，
         * 这条心跳要是在桌面也跑，播放期间每 12 秒取一轮链——纯烧配额。
         *
         * **门槛从 `pf <= 0` 提前到 `pf <= 1`**（2026-12-04）：
         * `pf` 掉到 0 的那一帧正好就是曲终那一帧，那时 `playing` 已经是 false，
         * 上面这个条件不成立 → **表见底的那一刻永远补不上**，只能走原生 relay；
         * iOS 后台 relay 取链全超时，用户听到的就是「放完这一首就停」。
         * 留一首余量，表里还剩一首时前端就把下一批取好。
         */
        if ((isAndroid || isIOS) && p.playing && typeof p.pf === 'number' && p.pf <= 1 && !loadingRef.current && !pfBusy.current) {
          const now = Date.now()
          if (now - pfBeatAt.current > pfGap.current) {
            pfBeatAt.current = now
            const q = queueRef.current
            void bridge.trace(`pf beat 补表 pf=${p.pf} idx=${q.index} n=${q.queue.length}`)
            /* 表真空了：允许重取同一份计划（skip 只拦「例行重算」） */
            void buildPrefetchRef.current(q, { force: true })
          }
        }
      }))

      unsubs.push(bridge.onScanProgress(p => setScanProgress(p)))
    })()

    /*
     * 看门狗：每 2 秒跟原生对一次账。
     *
     * 为什么要它：这个界面所有「在放 / 没在放」都只靠 `player://state` 事件流喂。
     * 事件一旦断供（页面被系统冻过一段、WebView 重挂、订阅那段初始化里某个 await
     * 抛了错），前端就永远停在最后一帧：明明在出声，按钮却显示「播放」、
     * 或者转圈永远不停 —— 用户点它，发出去的是**相反**的那条命令，
     * 表现就是「点暂停它又接着播」「点了完全没反应」。
     * 这里用最笨也最可靠的办法兜住：原生手里有真相，隔两秒问一次，不一致就纠正。
     * 只在「确实不一样」时写 state，不会让界面抖。
     */
    /*
     * 网络真的回来了：把重试额度还回去，让看门狗立刻再试一次那一首。
     *
     * 为什么不能只靠看门狗自己轮询：`navigator.onLine` 在安卓 WebView 里经常
     * **一直返回 true**（它只看有没有网卡，不看到不到外网），所以「网断过又回来」
     * 这件事它看不见；而 `online` 事件在部分机型换 WiFi / 关飞行模式时也不发。
     * 两条路都挂上，谁先醒谁知道。
     */
    const netBack = () => {
      const f = failRetry.current
      /*
       * 网络回来：断网期间标死的那些歌要放出来重试。
       * 它们当时的失败**不是歌的问题**，是网的问题。
       */
      if (deadKeys.current.size) {
        deadKeys.current.clear()
        rescue.current = { key: '', n: 0 }
      }
      if (!f || loadingRef.current) return
      retryTries.current = { key: '', n: 0 }
      failRetry.current = { ...f, at: 0 }
      void bridge.trace('netback 额度重置，准备重试 idx=' + f.index)
    }
    window.addEventListener('online', netBack)
    /*
     * 「回到前台」也算网络回来。
     *
     * 安卓上系统掐后台网络（Doze / 省电冻结）时，WebView 的 `navigator.onLine`
     * 一直还是 true，`online` 事件**根本不会发**——用户把应用打开、网络解冻了，
     * 上面那条 `netBack` 却收不到任何信号，那一首就永远停在「网络暂不可用」。
     * 两条来路都挂：原生 `MainActivity.onResume` 推的 `app://resume`，以及
     * 页面自己的 `visibilitychange`（iOS / 桌面 / 个别不发事件 ROM 的兜底）。
     */
    const offAppResume = bridge.onAppResume(() => {
      void bridge.trace('app resume → netback')
      netBack()
    })

    /*
     * 前后台对账：Rust 那条 250ms 的 `player://state` 广播线程靠这个标志决定推不推。
     * iOS 进后台后 WebView 的 JS 被系统冻住，继续推只会把脚本堆在挂起的进程里
     * （放一晚上音乐就是十万条），所以后台一律停推，回前台立刻恢复。
     */
    const onVis = () => {
      const visible = document.visibilityState !== 'hidden'
      void bridge.setUiVisible(visible).catch(() => {})
      /* 回到前台：把断网期间没取到链的那一首立刻重试（见 netBack 的注释） */
      if (visible) netBack()
    }
    document.addEventListener('visibilitychange', onVis)
    onVis()

    const dog = window.setInterval(() => {
      if (!hydrated.current) return
      /*
       * 断网期间取链失败的那一首：网回来了自己再试。
       *
       * 为什么要跟看门狗绑在一起、而不是只听 `window 'online'`：安卓 WebView 的
       * `online` 事件在「换了 WiFi / 热点恢复 / 飞行模式关掉」这几种情况下未必发，
       * 而 `navigator.onLine` 又常常一直是 true（它只看有没有网卡，不看到不到外网）。
       * 所以这里退一步：**间隔 6 秒、最多两次**的无脑重试。真没网时也就是两条
       * 注定超时的请求，比「用户以为 App 坏了」便宜得多。
       */
      const f = failRetry.current
      if (f && !loadingRef.current && !playWant.current && !autoCancel.current && Date.now() - f.at > 6000) {
        /*
         * 已经响起来了就别再「重试」：原生等网成功后会把这一首自己接上
         * （netWatch / 探活 / 回前台重开），这时再 startLoad 一遍等于把刚出声的
         * 歌从头重放。
         */
        if (snapRef.current.playing && queueRef.current.index === f.index) {
          failRetry.current = null
        } else {
        const k = trackKey(f.track)
        if (retryTries.current.key !== k) retryTries.current = { key: k, n: 0 }
        if (retryTries.current.n < 2) {
          retryTries.current.n += 1
          failRetry.current = null
          void bridge.trace(`retry ${retryTries.current.n}/2 idx=${f.index} why=net`)
          startLoad(f.track, f.index, { why: 'retry-net' })
          return
        }
        /*
         * 额度用完了**不要**把记录删掉。
         *
         * 真机上「断网几分钟再连回来」才是最常见的形状：两次轮询（十几秒）早就打空了，
         * 这时网才回来。删掉记录等于彻底放弃那一首，用户还是得自己再点一遍。
         * 留着它，等 `online` 事件 / `navigator.onLine` 翻转时把额度还回去再试。
         */
        }
      }
      void bridge.playerState().then(st => {
        const cur = snapRef.current
        /*
         * 转圈卡住：原生已经有播放器或已经在出声，说明加载其实成了。
         *
         * 但**必须确认原生报的就是我在等的那一首**：换歌那一两秒里，上一首还在
         * 出声、时长也还在，照着它把转圈收掉，`loadingRef` 这层保护就跟着没了
         * ——下一帧状态一进来，`syncNativeIndex` 就把队列下标拽回上一首，
         * 用户看到的是「点了下一首，界面自己跳回去」（2026-11-29 app.log）。
         * 原生不报 `index`（老版本）时按「是」处理，别退回更糟的行为。
         */
        const waiting = loadIndex.current
        const idxOk = waiting == null || typeof st.index !== 'number' || st.index === waiting
        if (loadingRef.current && idxOk && (st.playing || st.duration > 0)) stopLoading()
        /*
         * **卡死兜底：原生说在播，位置却一直不动。**
         *
         * 「放着放着就停了」里最难查的一种：没有 `error`、没有 `ended`，
         * `playing` 一直是 true，只是永远停在同一秒。Rust 的 sink 空转、安卓的
         * 流断在半路，两边都会长成这个样子。以前没有任何路径能发现它，
         * 用户只能自己点下一首——这正是「音乐播不好」的那一类。
         *
         * 规则保守一点，别误伤弱网缓冲：
         *   · 20 秒位置不动（±0.4s）→ 先在原地 seek 一脚，多半能踢活；
         *   · 再 20 秒还不走 → 交给兜底（重载 → 换源 → 跳走）。
         * 暂停 / 加载中 / 用户按了停，一律不判。
         */
        {
          const s = stall.current
          const k = curLoad.current ? trackKey(curLoad.current.track) : ''
          const active = st.playing && !loadingRef.current && !autoCancel.current && k !== ''
          if (!active) {
            if (s.key !== '' || s.pos >= 0) stall.current = { key: '', pos: -1, at: 0, n: 0 }
          } else if (s.key !== k || s.pos < 0) {
            stall.current = { key: k, pos: st.position, at: Date.now(), n: 0 }
          } else if (Math.abs(st.position - s.pos) > 0.4) {
            /* 还在走：只刷新时间，保留「已经踢过一脚」的次数 */
            stall.current = { key: k, pos: st.position, at: Date.now(), n: s.n }
          } else if (Date.now() - s.at > 20000) {
            if (s.n < 1) {
              stall.current = { key: k, pos: st.position, at: Date.now(), n: 1 }
              void bridge.trace(`stall seek idx=${curLoad.current?.index} pos=${st.position.toFixed(1)}`)
              void bridge.seek(st.position).catch(() => {})
            } else {
              stall.current = { key: k, pos: st.position, at: Date.now(), n: 0 }
              void bridge.trace(`stall salvage idx=${curLoad.current?.index} pos=${st.position.toFixed(1)}`)
              /* 位置 20 秒没动：不管是不是网络，都当「现在网不稳」，淘汰先停一轮 */
              noteNetworkWeak()
              salvageRef.current?.('stall')
            }
          }
        }
        /*
         * **曲终静默兜底**（见 `silentEnd` 的注释）。
         *
         * 和上面那条卡死检测互补：那条只认 `playing=true` 的「假在播」，
         * 这一条管 `playing=false` 的「真停了」——歌确实放完了，下一首却一直
         * 没被任何人接上。原生 `relay_next` 现场取链可能十几分钟才回来，
         * 期间 `ended` 没置、`error` 没有，只有这两句能让用户重新听到声音。
         */
        {
          const k = curLoad.current ? trackKey(curLoad.current.track) : ''
          /*
           * 只认「贴到末尾」：中途的 `playing=false` 是用户在锁屏 / 耳机 /
           * 控制中心按的暂停，必须尊重（2026-12-03 11:19 那次就是这种）。
           */
          const atEnd = st.duration > 0 && st.position >= st.duration - 3
          /* 先记账：这一首真的响过，「曲终没接上」才有资格判 */
          if (k !== '' && st.playing && !loadingRef.current && silentEnd.current.key !== k) {
            silentEnd.current = { key: k, at: 0, seen: true }
          }
          const s = silentEnd.current
          const idle =
            k !== '' &&
            s.key === k &&
            s.seen &&
            st.playing === false &&
            atEnd &&
            !loadingRef.current &&
            !autoCancel.current &&
            !playWant.current
          if (!idle) {
            if (s.at !== 0) silentEnd.current = { key: s.key, at: 0, seen: s.seen }
          } else if (s.at === 0) {
            silentEnd.current = { key: k, at: Date.now(), seen: true }
          } else if (Date.now() - s.at > 4000) {
            silentEnd.current = { key: '', at: 0, seen: false }
            const q = queueRef.current
            /*
             * 界面下标可能是冻结期间的旧账：原生在曲末报的那一首比界面靠后时，
             * 「下一首」要从原生那首往后数，否则就是一口气往回跳。
             */
            const up = tailCatchUpIndex(q, st)
            const base = up != null && up > q.index ? { ...q, index: up } : q
            const nx = advance(base)
            void bridge.trace(
              `silent-end idx=${base.index} pos=${st.position.toFixed(1)}/${st.duration.toFixed(1)} -> ${nx ? nx.index : 'none'}`,
            )
            if (!nx) {
              /* 队列空了：交给通用出口，它会按「只有一首」的语义提示，不会死转 */
              salvageRef.current?.('silent-end')
            } else {
              const { event: _e, ...rest } = nx
              const t = rest.queue[rest.index]
              if (t) {
                lastPlayedIndex.current = rest.index
                loadedRef.current = trackKey(t)
                commitQueue(rest)
                startLoad(t, rest.index, { why: 'silent-end' })
              }
            }
          }
        }
        /* 用户刚点完、在等原生回声：别抢方向盘 */
        if (playWant.current) return
        /*
         * 位置也要对账，**不能只看播放态**。
         *
         * 事件流断掉的时候（WebView 重挂、订阅那段某个 await 抛错），界面会冻在
         * 最后一帧：歌在响、封面歌词都对，**只有进度条不动**。以前这条判断只比
         * `playing`，两边都是 true 就什么都不做——于是「在放但进度条停住」这个
         * 症状没有任何自愈路径（2026-11-16 用户报的那条）。
         * 3 秒是容差：正常一帧 250ms，差到 3 秒说明前端已经跟不上了。
         */
        const drift = Math.abs(st.position - cur.position)
        if (st.playing !== cur.playing || (st.playing && drift > 3)) {
          commitSnapshot({
            ...cur,
            playing: st.playing,
            position: st.position > 0 ? st.position : cur.position,
            duration: st.duration > 0 ? st.duration : cur.duration,
          })
        }
        /*
         * 下标也要对账——**这条是 iOS 从后台回来的救命道**。
         *
         * `player://state` 事件流断了的时候，播放态和进度会被上面那段拉回来，
         * 但「现在放到第几首」没人管：原生自己接了下一首（auto / relayed），
         * 前端还停在上一首，界面就是用户 2026-11-24 报的样子——
         * **歌在响，封面和标题一直不动**。
         * 对齐本身幂等（下标一样就返回），每 2 秒问一次不值得省。
         */
        syncNativeIndexRef.current(st)
      }).catch(() => { /* 问不到就算了，下一次再试 */ })
    }, 2000)

    return () => {
      window.clearInterval(dog)
      document.removeEventListener('visibilitychange', onVis)
      window.removeEventListener('online', netBack)
      offAppResume()
      unsubs.forEach(u => u())
    }
  }, [])

  /* 队列变化 → 播放当前曲 */
  useEffect(() => {
    queueLenRef.current = queueState.queue.length
    const t = currentTrack(queueState)
    if (t && queueState.index !== lastPlayedIndex.current) {
      lastPlayedIndex.current = queueState.index
      /*
       * **原生手里正在响的已经是这首：什么都别做。**
       *
       * 这条 effect 只看「队列变了、下标变了」，可分不清「真的换了歌」和
       * 「别的 state 更新把队列对象换了个新的」。后者一旦走到 `startLoad`，
       * 第一件事就是「换歌前的静音」（`bridge.pause`）→ 取链 → 再出声，
       * 用户听到的就是**歌自己停了**（用户 2026-11-15 报的「连点两次下一首，
       * 歌曲就会暂停播放」）。原生那帧状态是同步可读的，先问一句最便宜。
       */
      const live = lastKnownPlayerState() as { index?: number; playing?: boolean } | null
      if (live && live.playing === true && live.index === queueState.index) return
      /*
       * 上一轮加载还在飞 / 用户点名还没被原生认账时，别再叠一枚 why=queue。
       *
       * 2026-12-01：原生对齐（112）与用户 next（113）同拍竞速——对齐先改了
       * state，next 的 commit 紧跟着又改一次，两次渲染各触发本 effect 一回，
       * 发出「重载正在播的 112」和「跟 next 那枚抢跑的 113」两枚重复加载，
       * 卡片和声音就此分家（用户报的「歌名大天蓬、音频一路向北」）。
       * 加载中不补刀：真需要换的，等这轮落地后队列再变时自然会有下一次。
       */
      if (loadingRef.current || pendingIndex.current != null) return
      /*
       * 队列被编辑（删歌、拖排序）导致「当前曲」换了一首时，**别替用户按播放**。
       * 他要是正暂停着，就静默把这一首准备好；`autoCancel` 此刻正是「用户在暂停」
       * 的真值（按播放时会被清掉）。
       */
      startLoad(t, queueState.index, { keepPause: autoCancel.current, why: 'queue' })
    }
  }, [queueState])

  /**
   * 歌词统一入口搬到模块级了（`lyricsFor`）：歌词预告（`pushLyricsForPlan`）
   * 要用同一份入口——走 lrclib 的话在线歌几乎都拿不到带时间轴的词。
   */

  /* 歌词：跟随当前曲目加载（本地优先，miss 后在线），全应用共享 */
  const currentId = currentTrack(queueState)?.id ?? null
  const curCover = currentTrack(queueState)?.cover ?? null
  curOnlineRef.current = isOnlineTrack(currentTrack(queueState))

  /*
   * 当前这首的封面**顺手存一份到本地**。
   *
   * 断网时在线曲目只有音频能播（缓存过的），封面是 CDN 直链、拿不到就只剩
   * 一块灰渐变。存一份之后 `coverUrlOf` 会优先用本地那张。
   * 只存「正在听的这一首」：列表里几十张全下会白烧流量（见 `rememberCover`）。
   */
  useEffect(() => {
    if (curCover) rememberCover(curCover)
  }, [curCover])

  /*
   * 同步给系统媒体会话（SMTC）。
   *
   * 这一步不是「顺手做的好看」：Windows 的耳机线控/蓝牙按键是**按会话**路由的，
   * 没有会话就没有按键，锁屏和音量浮层也不会显示歌名。状态只在换歌与播放/暂停时变，
   * 不跟着 progress 每 250ms 刷。
   *
   * cover / fav 是安卓通知用的（桌面端 Rust 只认四个参数，多传的字段会被忽略）：
   * MIUI 的媒体卡片没有封面大图就画成一片空白；收藏态变了也要重推一次，
   * 通知上的那颗心才能跟着亮/灭。
   */
  const favs = useFavs()
  const curFavOn = currentId ? favs.has(currentId) : false
  /*
   * 收藏集合的 ref：递原料链（native_chain）时要带上「这首收没收藏」，
   * 原生自己接歌推系统卡时才有那颗 ♡ 可填。
   *
   * **用 ref 而不是直接依赖 `favs`**：原料链是整张歌单（几千首），
   * 每收藏一次就重推一遍 = 白序列化几 MB。ref 只取「递的那一刻的真值」。
   */
  const favsRef = useRef(favs.ids)
  favsRef.current = favs.ids

  /* ---------------- 播放历史：真正出声了才记 ---------------- */
  /**
   * **页面重载后先跟原生对表。**
   *
   * iOS 会把 WebView 整页重载（日志里 `boot.html` 会再打一遍，而原生 `boot` 只有
   * 一条），前端的 `epochRef` 从 1 重新数，原生 `latest_epoch` 还停在旧值上。
   * 不清零的话，重载后的前几次加载全被 `if epoch < latest` 挡掉——用户点了歌没
   * 声音、索引又被兜底拉回旧曲，看着就是「点了没反应，还自己跳到别的歌」。
   * 必须排在最前面：任何一次 `startLoad` 之前。
   */
  useEffect(() => { void bridge.playerEpochReset() }, [])
  /**
   * 只在「这首真正开始播」时记一条：`playing` 来自事件流（不能拿意图充数），
   * 同一首歌只记第一次（暂停再续不算新的一次）。换歌必换 `currentId`，
   * 所以 ref 一比对就知道该不该记。
   */
  const lastHist = useRef<string | null>(null)
  useEffect(() => {
    if (!snapshot.playing || !currentId || lastHist.current === currentId) return
    const t = currentTrack(queueState)
    if (!t) return
    lastHist.current = currentId
    void recordHistory(t)
  }, [snapshot.playing, currentId, queueState])

  /**
   * 启动时把**原生**记下的后台播放并进来（iOS 后台 JS 被冻，上面那条 effect
   * 不会跑，见 lib/history.ts 的 `mergeNativePending`）。
   *
   * 只做一次：回到前台那几次由 history.ts 里的 visibilitychange 监听负责，
   * 不必在这里跟着播放状态反复拉。
   */
  useEffect(() => { void mergeNativePending() }, [])

  /* ---------------- 下一首预告（安卓：息屏时自动接歌靠它） ---------------- */
  /**
   * 往前预告几首。
   *
   * 这个数就是「熄屏后还能自己播多久」：预告表是原生**唯一**的续播依据，
   * 用完就只剩 `ended` 一帧推给 JS（那时 WebView 往往已经被系统摁住，
   * 没人接就停在两首之间）。所以它不能是 0。
   *
   * **但也不能是 10。** 每一项都要走一遍 `resolvePlayUrl`：注册表重搜 +
   * 本平台各档取链（并行竞速）+ 700ms 后起跑的「其它平台搜索」，10 项叠起来
   * 是几十个请求同时打到同一批平台上。真机表现是：点开一首没听过的歌，
   * 出声之后网就开始被这些后台请求挤，缓冲走走停停，用户以为「加载一半坏了」。
   *
   * 用户 2026-11-15 的原话：「顶多预加载下一首我感觉就差不多了」。
   * 取 2：下一首 + 再下一首兜底（第一首取链失败时表里还有一条，不至于断）。
   */
  /*
   * 表深 6（2026-11-24 是 2，之后 4，2026-12-04 提到 6）。
   *
   * iOS 后台 JS 被冻住，没人补表——原生曲终接完手里这几首就停在曲末。
   * 2026-12-04 实测：表里 4 首、还全被用户跳歌跳成 stale，曲终直接断；
   * 而原生 relay（srchost）在这台机器上 5 条脚本全「取链超时」，
   * 后台根本没有第二条路。6 首 ≈ 21 分钟，够撑过「一觉醒来还在放」的常见场景。
   *
   * 代价是多两次取链；有 sig-skip（同一份计划 2 分钟不重取）、pf beat
   * （余量 ≤1 才补）两道闸兜着，缓存命中的歌（见缓存优先）完全不花配额。
   */
  const PREFETCH_N = 6
  /**
   * 取链并发度。
   *
   * 4 路在真机上被量出来是会拖慢「点歌那一下」的（2026-11-15 A/B：同一批歌
   * 3.7s vs 2.1s）——每条 `resolvePlayUrl` 内部本来就有三条泳道在跑。
   * 现在整表只有 2 首，直接串行：**任何时刻都不和用户点的那首歌抢请求**。
   */
  const PREFETCH_CONC = 1
  /** 每次重算都换号：旧轮次在下一个 await 边界自己退出（同 resolvePlayUrl 的 cancel） */
  const prefetchSeq = useRef(0)
  const prefetchTimer = useRef(0)
  /**
   * 上一次「按状态帧补表」的时间。
   *
   * 补表原来只有 `prefetchTimer` 一条路（1200ms setTimeout），而熄屏后 WebView 会把
   * 定时器节流到分钟级，在线歌的预告表就补不上——原生放完手里那两首就停在曲末。
   * 现在多一条：原生每 250ms 推一帧（走 evaluateJavascript，不受定时器节流），
   * 帧里带 `pf`（表里还剩几首），这里看到 0 就补。这个 ref 只是防抖，别每帧都取链。
   */
  const pfBeatAt = useRef(0)
  /**
   * 有没有一次补表正在进行。
   *
   * 没有这个闸会出现**自我取消的死循环**（2026-11-17 真机日志确认）：
   *
   *   状态帧每 250ms 一帧，`pf=0` 一直成立 → 每 12 秒触发一次补表 →
   *   每次 `buildPrefetch` 开头都 `++prefetchSeq`，把**上一次还没跑完**的那次取消 →
   *   上一次在 `await resolvePlayUrl` 里返回，`seq !== prefetchSeq` 直接退出，
   *   一张表都没递出去 → `pf` 还是 0 → 12 秒后又来一遍。
   *
   * 日志里的形状是：`pf beat 补表 pf=0` 每 10~16 秒重复一次，而
   * `setPrefetch n=` 一行都没有 —— 也就是说原生手里那张表**一直是空的**，
   * 在线歌放到当前这首结束就没人接；能接着放全靠 `ended` 交给 JS 走完整加载
   * （而这条链在后台随时会被冻住）。这正是「放着放着就停/只在两首之间来回」。
   *
   * 所以：补表期间不许再起一次；真需要立刻重算（换歌、改队列）时，
   * 由调用方先 `prefetchSeq.current++` 把它作废，那个口子留给 `buildPrefetch` 的
   * 常规入口，不在这里堵。
   */
  const pfBusy = useRef(false)
  /** 正在跑的那一轮是「从哪首算起」：用来区分「纯重算」和「真换歌」 */
  const pfRunningIdx = useRef(-1)
  /** 跑的过程中来的重算请求（只留最新的一个） */
  const pfPending = useRef<QueueState | null>(null)
  /**
   * 两次补表之间至少隔多久。
   *
   * 正常情况下 12 秒（一次取链最多十来秒，别再往上叠）。但如果这次**一首都没取到**，
   * 说明平台这会儿正在限流 / 没网 —— 再按 12 秒硬刷，等于用更高的频率去撞同一堵墙，
   * 反而把限流拖得更久。空表之后退到 60 秒。
   */
  const pfGap = useRef(12_000)
  /**
   * 上一次**真的递交成功**的那张表长什么样（起点 + 循环模式 + 计划下标）。
   *
   * 为什么需要：定时器（队列一变就 1.2s 重排）和 `visibilitychange` 会在同一首
   * 歌上反复触发重算，每次都要走 2 条 `resolvePlayUrl`。真机日志里一首 4 分钟
   * 的歌能看到 5 次 `pf plan base=0/4 -> [1,2] send=2` —— 同样的两首歌被反复
   * 取链，白烧平台配额（限流会直接抬高失败率）。
   *
   * 同一份计划在 2 分钟内已经递交过就不再取链；`force` 的那条路（原生 pf=0，
   * 表真的空了）不受这个限制。
   */
  const pfSentSig = useRef('')
  const pfSentAt = useRef(0)
  /**
   * 上一次「算预告表」时队列里都有哪些歌（只比 id，不含下标）。
   *
   * 队列内容真变了（换歌单 / 重排 / 删歌）就把原生那张表清掉——见下面那条 effect。
   * `null` = 还没比过（首帧），别拿空串去和真队列比。
   */
  const pfQueueFp = useRef<string | null>(null)
  const queueRef = useRef(queueState)
  /*
   * 镜像只在**状态真的变化之后**对齐，不在渲染期赋值。
   *
   * 渲染期赋值（`queueRef.current = queueState`）看起来更及时，但它会把
   * `commitQueue` 刚写进去的「乐观值」冲回上一版：`setQueueState` 提交之前，
   * 任何一次无关的重渲染（快照 250ms 一帧）都会先把旧队列写回镜像，
   * 「连点两下下一首」第二下就基于旧队列算回了同一首。
   */
  useEffect(() => { queueRef.current = queueState }, [queueState])
  /**
   * 用户动作改队列：**先写镜像，再交给 React**。
   *
   * 为什么不能只在 `setQueueState(updater)` 里做（以前的写法就是这样）：
   *
   *   · updater 必须是纯函数，React 有权**重放**它（并发渲染回滚、重新计算队列）。
   *     以前 `next()` / `playList()` 把 `startLoad()` 这种带副作用的调用塞在
   *     updater 里 —— 一旦被重放，就凭空多出一次「换歌前的静音 + 取链」，
   *     用户听到的就是**歌自己停了**，而且时序随机、极难复现。
   *   · 副作用里还要读「下一首是谁」，那必须读**算完之后**的状态；渲染还没发生，
   *     闭包里的 `queueState` 是旧的。
   *
   * 现在的分工：动作函数同步算出新队列 → 写镜像（连点两下也一步一算）→
   * `setQueueState` 只负责把这份新状态交给 React → 再在外面发起加载。
   */
  const commitQueue = useCallback((st: QueueState) => {
    queueRef.current = st
    setQueueState(st)
  }, [])
  /**
   * 最新一版 `buildPrefetch`。
   *
   * **不能把 `buildPrefetch` 直接放进 effect 的依赖里**：它 `useCallback` 的依赖
   * 是 `favs`，而 `useFavs()` 每次都返回一个新对象 —— 这个函数每帧都是新的，
   * effect 于是每帧「清定时器 → 重排定时器」，1200ms 的定时器在播放时
   * （位置 250ms 一帧）**永远等不到触发**。2026-11-15 实测：`[pf]` 一行日志都没有，
   * 原生 `setPrefetch` 也从没被调用过 —— 也就是说「预告表」这条链路当时压根没跑，
   * 息屏后能连着听几首全靠运气。
   */
  const buildPrefetchRef = useRef<(q: QueueState, opts?: { force?: boolean }) => Promise<void>>(async () => {})

  /**
   * 把「接下来会放的几首」的直链递给原生。
   *
   * 为什么要有：自动下一首整条链路（取直链 → play_url）都捏在前端，而息屏之后
   * WebView 的任务会被系统摁住——上一首自然放完时没人拉下一首，声音就停在
   * 两首之间，亮屏才接上（用户 2026-11-09 反馈）。原生手里有直链就能自己接。
   *
   * 顺序用 `advance` 模拟，所以随机播放 / 单曲循环跟真放时一致：
   *   · 单曲循环 → 同一首预告 N 份（原生放完重开这条链，不再等 JS）
   *   · 走到队列末尾 → `advance` 返回 null，表就短一截
   */
  const buildPrefetch = useCallback(async (base: QueueState, opts?: { force?: boolean }) => {
    /*
     * 桌面（Windows）没有 `next_prefetch` 这条命令，表递过去也没人接，挡在门外。
     *
     * **iOS 必须放进来。** 以前这里只放安卓（`if (!isAndroid) return`），于是
     * iPhone 上这张表从来没递过——原生 `pf` 恒为 0，曲终只能现场取链（relay）。
     * 2026-11-24 用户日志里一条 `pf recv` 都没有、`end … pf=0 chain=292`，
     * 就是这条守卫造成的：整张歌单递到了，直链表却是空的。
     */
    if (!isAndroid && !isIOS) return
    /*
     * 同一个「起点」的重算没有任何意义 —— 挡在门外。
     *
     * 2026-11-17 真机日志里出现过 `pf abort 被新一轮顶掉` 连着来：状态帧那条路
     * 已经被 `pfBusy` 挡住了，但**定时器（队列一变就 1.2s）和 `visibilitychange`
     * 这两条路没挡**。它们在同一首歌上反复重算，每次都把上一轮还在 `await
     * resolvePlayUrl` 里的那次作废，结果又是「一轮都没递出去，pf 一直是 0」。
     *
     * 注意不能简单 return：换歌时必须让旧表作废（否则原生会拿上一首算出来的
     * 「下一首」去放别的歌）。判据就是起点下标：同一下标＝纯重算，记一笔排队；
     * 下标变了＝真的换歌，放行并打断旧的。
     */
    if (pfBusy.current) {
      if (base.index === pfRunningIdx.current) {
        pfPending.current = base
        return
      }
      void bridge.trace(`pf 换歌打断 base=${base.index} 旧=${pfRunningIdx.current}`)
    }
    const seq = ++prefetchSeq.current
    pfBusy.current = true
    pfRunningIdx.current = base.index
    try {
    const plan: { index: number; track: LocalTrack }[] = []
    let walk = base
    for (let k = 0; k < PREFETCH_N; k++) {
      const n = advance(walk)
      if (!n) break
      walk = n
      const t = walk.queue[walk.index]
      if (!t) break
      /* 单曲循环就是要同一首反复放；其他模式下撞到重复下标说明绕回环了 */
      if (walk.repeat !== 'one' && plan.some(x => x.index === walk.index)) break
      plan.push({ index: walk.index, track: t })
    }
    /*
     * 歌词单独走一份**更长**的计划。
     *
     * 直链要现在就取（每一首都是一次平台取链，`PREFETCH_N` 才 6），
     * 歌词不一样：`lyricsFor` 命中的是平台歌词接口，代价小得多，而且
     * `exact` 那一路会**落盘**——原生后台换歌时按曲目 id 直接读（见
     * `ios_media::bind_lyrics`）。多预取一首 = 后台多一首「断网也有词」。
     *
     * 2026-12-09 的日志里 183 次心跳有 86 次卡上没有词：直接原因是
     * 「预推只覆盖 6 首，之后 JS 冻着没人补」。
     */
    const lyricPlan: { index: number; track: LocalTrack }[] = []
    {
      let w = base
      for (let k = 0; k < LYRIC_PREFETCH_N; k++) {
        const n = advance(w)
        if (!n) break
        w = n
        const t = w.queue[w.index]
        if (!t) break
        if (lyricPlan.some(x => x.index === w.index)) break
        lyricPlan.push({ index: w.index, track: t })
      }
    }
    /*
     * **同一份计划刚递交过就别再取链。**
     *
     * 定时器（队列一变就 1.2s 重排）和 `visibilitychange` 会在同一首歌上反复
     * 触发重算，算出来的还是同样两首。2026-11-17 真机日志里，一首 4 分钟的歌
     * 出现 5 次 `pf plan base=0/4 -> [1,2] send=2` —— 也就是同两首歌被取链
     * 5 遍，白烧平台配额（限流本身就是失败率的一大来源）。
     *
     * `force` 那条路（原生状态帧里 pf=0，表真的空了）不受限制：宁可多取一次，
     * 也不能让播放器手里没货。
     */
    /* 计划里带 track id：队列被重排/换歌但下标恰好相同时，不能当成同一份计划 */
    const sig = `${base.index}|${base.repeat}|${base.order}|` +
      plan.map(x => `${x.index}:${x.track.id}`).join(',')
    if (!opts?.force && sig === pfSentSig.current && Date.now() - pfSentAt.current < 120_000) {
      void bridge.trace(`pf skip 同一计划 [${plan.map(x => x.index).join(',')}] base=${base.index}`)
      return
    }
    /*
     * 并发取链，不再一首一首 await。
     *
     * 串行的代价在「秒」这个量级上：每首 1~3 秒，10 首就是十几秒，而页面一进
     * 锁屏就被冻住——冻住那一刻拿到几首算几首。用户点开播放随手熄屏时，串行
     * 版往往一首都还没递出去，于是「只播一首就停」。
     */
    const slots: (Record<string, unknown> | null)[] = new Array(plan.length).fill(null)
    let cursor = 0
    const worker = async () => {
      for (;;) {
        const i = cursor++
        if (i >= plan.length || seq !== prefetchSeq.current) return
        const t = plan[i].track
        /*
         * 封面要么给**本地已落盘的绝对路径**，要么给网址，但绝不给空串。
         *
         * 原生曲终接歌发生在后台（WebView 早冻住了），封面只能由它自己下载
         * （`coverart::resolve`，6 秒超时）。iOS 后台网络一掐，这次下载就失败，
         * 随后 `smtc::apply` 推的是一份**没有 artwork** 的整份覆盖 —— 系统卡上的
         * 封面直接被抹掉，要等用户重新打开 App（前端推本地路径）才回来。
         * 2026-12-04 用户报的「息屏亮屏后封面不显示，除非再次打开应用」就是它。
         *
         * 所以这里优先给本地副本（读文件必成），没副本的顺手让它落盘
         * （`rememberCover(url, 0)` 立即下载，下一轮递表就能给路径了）。
         *
         * 另外 `??` 挡不住空串：`t.cover` 是 `''` 时会直接落到原生手里，
         * `resolve("")` 返回 None，和没封面一模一样。这里用 `||`，一次筛干净。
         */
        const imgUrl = t.cover || effectiveSong(t.id)?.img || ''
        const coverPath = cachedCoverPath(imgUrl)
        if (imgUrl && !coverPath) rememberCover(imgUrl, 0)
        const head = {
          index: plan[i].index,
          /*
           * 曲目 id 一并递过去：原生后台接歌推系统卡时，要拿它去缓存目录读
           * 前端落盘的歌词（`lrc_<hash(id)>.lrc`）。没有 id 就只能退回
           * 「歌名 - 歌手」——用户 2026-12-09 报的「锁屏歌词推不过去」。
           */
          id: t.id,
          title: t.title,
          artist: t.artist,
          album: t.album,
          cover: coverPath || imgUrl,
          fav: favs.has(t.id),
          duration: t.duration || 0,
        }
        if (!isOnlineTrack(t)) { slots[i] = { ...head, path: t.path }; continue }
        try {
          /*
           * **等用户的手停下来再取链。**
           *
           * 一条 `resolvePlayUrl` 里至少三条泳道（本平台竞速 + 兜底 + 700ms 后起跑的
           * 跨平台搜索），每条都要解析 JSON、走一遍桥；这在用户滑列表的时候插进去，
           * 就是一次几十毫秒的主线程卡顿。预告表本来就不着急（当前这首已经在放了），
           * 让它排在手指后面完全没损失。
           */
          await waitIdle(700)
          if (seq !== prefetchSeq.current) return
          /*
           * **缓存优先**：已经整曲落盘的歌直接按本地文件进表。
           *
           * 原生曲终接歌拿到的是本地路径的话，后台接歌就不再依赖「直链没过期 +
           * 后台网络可用」，也完全不花平台配额。命中判定和 startLoad 那条路
           * （见上方「先看缓存」）同一套：同一首歌不该一边走缓存播、一边进表时
           * 又去取链。
           */
          const hit = await cachedAudio(
            t.id,
            effectiveSong(t.id)?.interval || t.duration || 0,
            effectiveSong(t.id)?.name || t.title || '',
          ).catch(() => null)
          if (seq !== prefetchSeq.current) return
          if (hit) { slots[i] = { ...head, path: hit }; continue }
          const r = await resolvePlayUrl(t, { cancel: () => seq !== prefetchSeq.current })
          slots[i] = { ...head, url: r.url, duration: r.duration || head.duration }
        } catch (e) {
          /*
           * 单条取不到就少撑一首：不写进表，原生放到那儿会走老路（交还前端）。
           *
           * 但**必须留下原因**：`send=0` 这种「计划有两首、一首都没取到」是
           * 「后台只循环两首」的直接原因（表一直是空的），以前这里是静默 catch，
           * 真机上只能看到 `send=0` 却不知道是限流、断网还是没源。
           */
          void bridge.trace(`pf 取链失败 idx=${plan[i].index} "${t.title}" ${(e as Error)?.message ?? String(e)}`)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(PREFETCH_CONC, plan.length) }, worker))
    if (seq !== prefetchSeq.current) { void bridge.trace('pf abort 被新一轮顶掉'); return }
    /* 取链失败的项留空，压掉——原生按 FIFO 播，缺一首就是少撑一首 */
    const items = slots.filter(Boolean) as Record<string, unknown>[]
    /*
     * 一行日志要能回答三个问题：从哪首算起、算出来是哪几首、真递过去了几首。
     * 「只剩两首循环」这类症状，靠这一行就能看出是「计划本来就只有两首」还是
     * 「计划有 4 首但取链只成功 2 首」。
     */
    void bridge.trace(
      `pf plan base=${base.index}/${base.queue.length} -> [${plan.map(x => x.index).join(',')}] send=${items.length}`,
    )
    /* 一首都没取到 → 退到 60 秒再试（见 pfGap 的注释） */
    pfGap.current = items.length > 0 ? 12_000 : 60_000
    /* 记住这份表：同样的计划 2 分钟内不再重取（见上面 sig 的注释） */
    if (items.length > 0) {
      pfSentSig.current = sig
      pfSentAt.current = Date.now()
    }
    /*
     * `base` 必须一起递：预告表是 FIFO，原生曲终只认队头。用户连点几下「下一首」
     * 之后队列早就跑到第 8 首了，这张表还停在从第 5 首算的 `[6,7,8,9]`——
     * 队头一取，唱的就是**前面**那首（2026-11-24 反馈「自动切换切到前面的歌」）。
     * 原生拿 `base` 和「此刻真正在放的第几首」对一下，对不上就整表作废走 relay。
     */
    void bridge.invoke('next_prefetch', { items, base: base.index }).catch(() => { /* 桌面端没有这条命令 */ })
    /*
     * **顺便把「接下来几首」的歌词也递过去。**
     *
     * 后台自动接歌时前端 JS 冻着，推不了「当前那首」的词表；原生手里没有词，
     * 锁屏卡第一行就只能退回「歌名 - 歌手」（用户 2026-12-05 实报：「后台自动
     * 切歌时，灵动岛的歌词推送不过去，就只会显示歌名和歌手」）。
     *
     * 所以在**前台**（表是在前台算的）顺手把这几首的词也拉下来递给原生：
     *   · 词是「带时间轴」的才递——纯文本歌词（lrclib 的 plainLyrics）没有
     *     时间戳，喂给锁屏卡只会按秒数乱取句；
     *   · **不 await**：取链那条命脉不能等歌词（`next_prefetch` 已经递出去了），
     *     歌词晚一步到不影响出声，晚很多步才影响卡上有没有词；
     *   · 拉不到就跳过（原生那边还有自己找 lrclib 的一条兜底）。
     */
    void pushLyricsForPlan(lyricPlan, () => seq === prefetchSeq.current)
    } finally {
      pfBusy.current = false
      pfRunningIdx.current = -1
      /*
       * 跑的过程中有人要重算（队列/循环模式/喜欢状态变了）：等这一轮收工再算。
       * 现在就重算等于把刚取到的几首扔掉——真机上「只剩两首循环」那阵子，
       * 一半的时间花在重复取同一批歌上。
       */
      const pend = pfPending.current
      pfPending.current = null
      /*
       * 只有**内容真的变了**才重算。
       *
       * 之前写的是 `pend.queue !== base.queue`（引用比较）—— `commitQueue` 每次都
       * 造新对象，于是「同一队列的重算请求」也会被当成换队列，收尾时立刻再算一轮，
       * 新一轮又把下一轮顶掉…… 真机表现就是 `pf abort 被新一轮顶掉` 每几秒一次、
       * `send=` 一次都没有。比内容（`queueFingerprint`）才断得干净。
       */
      if (pend && queueFingerprint(pend) !== queueFingerprint(base)) {
        void buildPrefetchRef.current(pend)
      }
    }
  }, [favs])
  /* 每帧同步一次：定时器/可见性回调都从 ref 取，避免被「每帧都是新函数」拖着重排 */
  buildPrefetchRef.current = buildPrefetch

  /*
   * 原生自己接了下一首：把前端队列下标追上去。
   *
   * 两个来源，语义完全一样（都只**对齐**，绝不再 `advance` 一次，否则连跳两首）：
   *   · `auto`    —— 直链表（`next_prefetch`）里有货，原生直接接
   *   · `relayed` —— 直链表空了，原生内嵌 QuickJS 现场取链接上（见 player.rs relay_next）
   *
   * 调用点有两个：`player://state` 事件流（250ms 一帧）和 2 秒一次的看门狗。
   * 后者不是冗余——iOS 从后台回来时事件流可能已经断了，只靠前者，用户看到的
   * 就是「歌在响、封面标题不动」。
   */
  syncNativeIndexRef.current = (st) => {
    /*
     * 用户点歌正在取链（1~3 秒）时，**绝不能**被原生残留的 auto/relayed 对齐打断。
     *
     * 2026-11-25 app(3).log：点列表 idx=23（ep=9）后一直不响，而上一首 idx=24
     * 刚 relay 接上、`relayed=24` 还挂在原生快照里。用户点 23 后、play_url 落地前
     * 这 3 秒窗口里每 250ms 一帧的状态都带着 relayed=24，下面这段会把前端刚点的
     * 23 强行拽回 24，还 `stopLoading()` 掐断取链——界面切回旧歌、声音没了。
     *
     * 用户主动点歌的意图永远优先：加载中的对齐信号一律忽略。原生那轮接歌的
     * 下标即使是对的，用户点歌成功后 `play_url` 会清掉 auto/relayed 并给出真值；
     * 万一这轮加载失败，失败分支会自己处理，不需要这里的对齐来兜。
     */
    if (loadingRef.current) {
      /*
       * 冻结残值放行：挂起前点歌、确认帧没到就锁屏，醒来 loadingRef 还挂着，
       * 对齐被永久挡死——「歌名和声音分家」就是这条造成的（2026-12-01：
       * next 后取链冻在网络里 16 分钟，醒来卡片大天蓬、声音还是一路向北的尾巴）。
       * 取链整轮 ≤11s，墙钟 20s 还在加载的一定是残值，stopLoading 收掉；
       * 真还在飞的（<20s）照旧挡——那正是用户刚点名、原生没认账的窗口。
       */
      if (Date.now() - loadAtWall.current <= 20_000) return
      stopLoading()
    }
    /*
     * 用户点的那一首还在路上（见 `pendingIndex`）。
     *
     * 这一帧里的 `index` / `auto` / `relayed` 报的全是**上一首**的旧账：原生还没
     * 收到新的 play_url。照着它对齐，等于把用户刚点的那首顶掉——「点列表里的歌，
     * 它自己跳回来」就是这么来的。等原生真的报出那个下标（事件回流里撤牌）再说。
     */
    if (pendingIndex.current != null) {
      /* 墙钟（Date.now）：挂起期间照走。performance.now 冻结期间可能停在原地，
         36 分钟挂起醒来它像刚立牌一样——2026-12-01「next 错跳回 89」的帮凶 */
      if (Date.now() - pendingAt.current < 20000) return
      /* 迟迟没兑现（取链失败 / 原生没认）：作废，别把对齐永久挡死 */
      pendingIndex.current = null
    }
    /*
     * 取链失败的「3 秒后自动切下一首」倒计时还挂着：谁也别对齐。
     *
     * 2026-11-30 app.log：用户点「月亮照山川」(23) 取链失败，撤牌之后状态帧
     * 还在报恢复态的旧下标（19「梁家姑娘」，原生确实装着它但没在播）——
     * 帧兜底对齐照单全收，把队列拽回 19，3 秒后 skipfail 又从 19 算「下一首」
     * → 跳到 20「青春」，一首**已经听过的歌**。这 3 秒窗口里 skip 马上会立
     * 新牌（带失败那首的下标），中间的帧全是旧账，对齐只会让界面来回跳。
     */
    if (skipTimer.current != null && skipTimer.current !== 0) return
    const q = queueRef.current
    const a = typeof st.auto === 'number' ? st.auto : -1
    const r = typeof st.relayed === 'number' ? st.relayed : -1
    /*
     * auto/relayed 都没信号时的兜底：**直接信帧里的原生 index**。
     *
     * 2026-11-29 app.log：后台连放 13~16 全靠原生 auto，但 iOS 冻结期间的
     * 状态帧会被系统丢掉，前台醒来那一帧 relay 已把 auto/relayed 清成 -1
     * （relay_next 走前必清）——对齐落空，JS 永远停在旧歌上（meta push
     * idx=12 而原生在 16），ended 分支还会拿旧下标把**听过的歌**再拉出来
     * 加载。而每一帧本来就带着原生的真实 index，它就是对齐的最后真值。
     * 加载不在飞行中时它和 auto 一样可信；停播时原生 index 是 usize::MAX，
     * 越界守卫天然挡掉。
     */
    /*
     * 帧 index 兜底（见上面 2135 行）只在**原生确实在播**时才可信。
     *
     * 2026-12-02 app.log：11:08 end idx=158「等」→ 原生 relay 现场取下一首的链
     * （card idx=159「可能」art=ok playing=false），取链要几十秒。这期间原生
     * playing=false、position 停在 213.7（=上一首 duration）、index 还是 158。
     * 11:09 看门狗这一帧拿 nat=158 兜底，把前端已经推进到 159 的队列**拽回 158**，
     * 同时 loadedRef 写成 158 的 key、curLoad 也指回 158 → 前端以为「已经加载」，
     * 原生 relay 取到链后报的却是 159，两边对不上，从此静音到 11:14 用户手动
     * 点 next 才恢复。
     *
     * 判据：停播 + 进度已到/超末尾（cap 在 duration 上）。这个状态下 index
     * 是「刚播完那首」，不是「正在播那首」；relay 取链中的空窗也满足，正好挡住。
     * 用户在歌曲中间暂停（position < duration）不受影响，那条 index 是有效的。
     */
    const atTail = st.playing === false
      && typeof st.duration === 'number' && st.duration > 0
      && typeof st.position === 'number' && st.position >= st.duration - 1.5
    const nat = !atTail && typeof st.index === 'number' ? st.index : -1
    /*
     * `relayed` 是原生明确点名的目标（含终态等待自愈的挂起曲）：
     * 它比 `auto`/帧 `index` 都权威，且允许往更靠前的下标对齐（锁屏按
     * 「上一曲」失败停在上一首时，旧 index 更大，取 max 会把界面拉回旧歌）。
     * 只有原生 user play 会清掉它，所以残留风险由原生的清除路径兜住。
     */
    const rIdx = r >= 0 && r < q.queue.length ? r : -1
    const natIdx = nat >= 0 && nat < q.queue.length ? nat : -1
    const auto = rIdx >= 0 ? rIdx : Math.max(a, natIdx)
    if (auto < 0) return
    if (q.index === auto) return
    /*
     * **原生没在出声时，不许把界面往「更靠前」的下标拽。**
     *
     * `atTail` 只挡「停播 + 进度已到末尾」那一种残值。换歌失败 / 取链中还有一种：
     * 原生挂着**上一首**、`playing=false`、进度停在中间（154/203）——这时 `nat`
     * 是上一首的下标，采纳就把界面拽回去，用户点「下一首」于是又算回刚才失败的那首
     * （2026-12-03 app.log：idx 4→3→4 反复加载「阿勒泰的故事」）。
     *
     * 后向对齐（原生 loop 绕回 0）只在原生真的在播时才成立，不受这条影响。
     * 例外：`relayed` 明确点名了目标（`rIdx >= 0`），按它对齐。
     */
    if (st.playing !== true && rIdx < 0 && auto < q.index) return
    const t = q.queue[auto]
    /* 队列刚被换掉、原生手里的下标越界：等下一次对齐，不要瞎写 index */
    if (!t) return
    playWant.current = null
    stopLoading()
    curLoad.current = { track: t, index: auto }
    loadedRef.current = trackKey(t)
    {
      const stSrc = nativeSrcOf(st as unknown as LiveProbe)
      if (stSrc) nativeSrc.current = { key: trackKey(t), src: stSrc }
    }
    loadExpect.current = t.duration || 0
    curOnlineRef.current = isOnlineTrack(t)
    lastPlayedIndex.current = auto
    /*
     * `queueRef` 必须**同步**写掉，不能等渲染后那条 effect：
     * 同一个回调里紧接着就可能有人读它（补预告表、落盘），读到旧下标就会
     * 按上一首重新算一遍表，原生照着放 → 同一对歌来回循环。
     */
    queueRef.current = { ...q, index: auto }
    setQueueState(s => (s.index === auto ? s : { ...s, index: auto }))
    void bridge.trace(`auto 对齐 idx=${auto}${auto === nat && auto > Math.max(a, r) ? ' (帧index兜底)' : ''}`)
  }

  /*
   * 队列一变就重算预告（当前曲 / 顺序 / 循环模式都会影响「下一首是谁」）。
   *
   * **必须等当前这首真的出声（`playing`）再排。**
   *
   * 2026-11-15 用户报「加载歌曲变慢了」：上一版为了抢在熄屏冻结之前，把延迟压到
   * 0.3s 并开 4 路并发取链——可这 0.3s 正好撞上「点歌那一下」自己还在取链。
   * 一条 `resolvePlayUrl` 内部就有本平台音源竞速 + 兜底平台 + 700ms 后起跑的
   * 「其它平台搜索」三条泳道，4 条预取叠上去就是十几个请求同时打同一批平台，
   * QQ/酷狗一限流，当前这首的链就排在后面 —— 用户等的那几秒全花在这儿。
   * 改成「当前这首出声了再排」：此刻它的链已经拿到，预取只和**下载**抢带宽，
   * 抢带宽有 `warmCache` 那套节流兜着，不会拖慢起播。
   *
   * 冻结风险仍然由下面那条 `visibilitychange` 兜：真·点开就锁屏的，那条会再递一次。
   */
  useEffect(() => {
    /*
     * iOS 也要这份预告表。
     *
     * 安卓靠它解决「熄屏后放完一首就停」；iOS 是同一个病灶——后台 WebView 的 JS
     * 会被系统冻住，`ended` 没人接。iOS 原生侧（Rust player）现在也会拿这张表
     * 自己接下一首（见 player.rs 的曲终检测），这里把表递过去就行。
     */
    if (!isAndroid && !isIOS) return
    window.clearTimeout(prefetchTimer.current)
    /*
     * **队列内容换了 → 原生手里那张表当场作废，不能等新表算出来。**
     *
     * 2026-12-04 用户报「音频和歌曲信息对不上」：切到 1314 首新歌单后，
     * 这一轮 `buildPrefetch` 被 iOS 冻死（`pf 换歌打断 … 旧=0` 隔了 20 分钟才出现），
     * 原生一直攥着上一张歌单 `base=15` 的表，曲终照着它接 → 声音是旧歌单第 16 首，
     * 界面按新队列显示第 16 首。现在两头都堵：原生那边 `base > cur` 一律作废，
     * 这边在「队列内容变了」的第一时间把表清空（同步 IPC，冻结前一定落得下）。
     *
     * 指纹**不含 index**：切一首歌不会换队列，表还能用；只有歌单/顺序/删除真的变了
     * 才清，免得每换一首就白扔一批已经取到的直链。
     */
    const fp = queueRef.current.queue.map(t => t.id).join(',')
    if (pfQueueFp.current !== null && pfQueueFp.current !== fp) {
      void bridge.trace(`pf 清表 换队列 旧=${pfQueueFp.current.length}字 新=${fp.length}字`)
      void bridge.invoke('next_prefetch', { items: [], base: null }).catch(() => { /* 桌面端没有这条命令 */ })
    }
    pfQueueFp.current = fp
    /*
     * **不再要求「当前这首已经出声」**（2026-12-04 定案，`app-2026-12-04(2).log`）。
     *
     * 原来这里 `if (!snapshot.playing) return`：用户跳着点歌（第 8 首 → 第 12 首）时，
     * 旧歌已停、新歌还在取链，`playing` 是 false，于是**这一轮换歌根本不排表**——
     * 原生手里那张表还按 base=8 算，里面是 `[9,10,11,12]`，跟当前下标毫无关系。
     * 等到第 12 首放完，`take_next_prefetch` 一看 base≠cur，按 `> cur` 清完只剩 0 项
     * → `pf stale ... -> relay` → 后台 relay 取链又是全超时 → **这一首放完就没了**。
     *
     * 现在只要队列下标 / 队列 / 顺序变了就重算（取链函数本身是幂等的）。
     * 「别跟点歌抢带宽」那条理由改由回调里的让路来守：当前这首还在取链就
     * 1.2 秒后再试，最多让三次——正常点歌 2~4 秒就 pick 完了，不会真等到第三轮。
     */
    const arm = (tries: number) => {
      prefetchTimer.current = window.setTimeout(() => {
        if (loadingRef.current && tries < 3) {
          arm(tries + 1)
          return
        }
        void buildPrefetchRef.current(queueRef.current)
      }, 1200)
    }
    arm(0)
    return () => window.clearTimeout(prefetchTimer.current)
  }, [queueState.index, queueState.queue, queueState.repeat, queueState.order])

  /*
   * 把「接下来能播的歌 + 取链原料 + 启用的音源脚本」整份递给原生。
   *
   * 这是「无限后台」的底座：直链表是 JS 算出来的，后台 JS 一冻就没人补；
   * 原生内嵌 QuickJS 跑同一批音源脚本（见 src-tauri/src/srchost.rs），
   * 手里有原料就能自己一直往下接，不必等前端醒过来。
   *
   * **递的是整张歌单**（从当前这首走到队尾，`loop` 让原生在队尾回头），
   * 所以依赖里**故意没有 `queueState.index`**：这张表不跟下标滚动，原生按
   * 「当前下标在表里的位置」自己找下一首。只有队列 / 顺序 / 音质真的变了才
   * 重推一次——否则几千首的歌单每换一首就要序列化几 MB，那才是真的卡。
   */
  const pushChainNow = useCallback(async () => {
      try {
        await builtinSource.ready()
        const quality = onlineQuality ?? (await getPreferredQuality())
        const q = queueRef.current
        /*
         * 走一遍「从当前这首开始的一整张歌单」。
         *
         * `advance` 三个模式都会回绕（列表循环回到 0、随机回到 order[0]、
         * 单曲循环原地返回同一首），所以这里按 `queue.length` 步走就够了，
         * 不需要再判 repeat；单曲循环第一步就原地打转，直接收一条。
         */
        const picked: Array<{ index: number; track: LocalTrack }> = []
        let walk = q
        for (let k = 0; k < Math.max(q.queue.length, 1); k++) {
          const t = walk.queue[walk.index]
          if (!t) break
          picked.push({ index: walk.index, track: t })
          const next = advance(walk)
          if (!next) break
          /* 单曲循环：advance 原地不动，一条就够（原生靠 loop 回头重放这首） */
          if (next.queue === walk.queue && next.index === walk.index) break
          walk = next
        }
        /*
         * 本地库里的歌直接给文件路径；在线歌曲只给「平台 + 原始对象」，
         * **不在这里查缓存**——原生接歌时会自己去缓存目录找（`cache_lookup_any`），
         * 而且能看到「递表之后才缓存好」的那些。在这边查一遍等于几千次 IPC，
         * 还只能看到递表那一刻的快照。
         */
        const items = picked
          .map(({ index, track }) => {
            /* 收藏态：原生接歌推系统卡时那颗 ♡ 要靠它（见 NativeChainItem.fav） */
            const fav = favsRef.current.has(track.id)
            if (!isOnlineTrack(track)) {
              return track.path
                ? { index, id: track.id, platform: '', quality: '', raw: null, duration: track.duration ?? 0, title: track.title ?? '', artist: track.artist ?? '', album: track.album ?? '', cover: track.cover ?? '', fav, path: track.path }
                : null
            }
            return nativeChainItem(track, index, quality, fav)
          })
          .filter(Boolean) as unknown as Array<Record<string, unknown>>
        if (!items.length) return
        /*
         * 递过去了没有，必须留痕。
         *
         * 2026-12-04 的日志里，切到 1314 首的新歌单后**一条 `chain recv` 都没有**
         * （还停在 41 首那张旧原料上）。原生 relay 于是按旧原料「找当前下标那一项」，
         * 新队列的 16 和旧歌单的 16 撞上 —— 一样的错歌。
         * 这条日志和原生的 `chain recv` 成对看，能立刻分清「前端没发」还是「发太大被丢」。
         */
        const t0 = Date.now()
        const approx = JSON.stringify(items).length
        await bridge.invoke('native_chain', {
          payload: {
            scripts: nativeScripts(),
            cookies: nativeCookies(),
            items,
            /* 走到窗口末尾回到第一项：队列本来就会回绕，原生据此永远接得下去 */
            loop: true,
          },
        }).then(
          () => { void bridge.trace(`chain push items=${items.length} ~${approx}字 ${Date.now() - t0}ms`) },
          (e: unknown) => {
            void bridge.trace(`chain push 失败 items=${items.length} ~${approx}字 ${Date.now() - t0}ms ${(e as Error)?.message ?? String(e)}`)
          },
        )
      } catch (e) {
        /* 原料凑不齐不影响正常播放：原生接不上会退回老路 */
        void bridge.trace(`chain push 出错 ${(e as Error)?.message ?? String(e)}`)
      }
  }, [onlineQuality, advance])

  /**
   * 把原生的「取链原料」清空。
   *
   * 换歌单时必须做：原料表里是**上一张歌单**的歌（`index` 从 0 排），
   * 原生 relay 找「当前下标那一项」时，两条队列的下标会撞在一起，接出来是
   * 别的歌（2026-12-04 用户报的「音频和歌曲信息对不上」）。
   *
   * 清空之后原生 relay 只会打一句 `relay 无下一项 … chain=0` 然后把局面交回
   * 前端 —— 宁可短暂接不上，也不能放错歌。
   */
  const clearChain = useCallback(() => {
    /*
     * 换队列 = 另一条时间线：先明确作废旧下标上的待播目标 / 挂起 relay。
     * 原生 `set_chain` 对空链本身保留 pending（那是「新链还没推来」的中间态），
     * 所以「换队列作废」必须由这一句明确送达。
     */
    void bridge.clearPendingTarget(true)
    if (!isIOS) return
    void bridge.invoke('native_chain', {
      payload: { scripts: [], cookies: {}, items: [], loop: false },
    }).then(
      () => { void bridge.trace('chain 清空（换队列）') },
      () => { /* 桌面端没有这条命令 */ },
    )
  }, [])

  /*
   * 最新一版挂到 ref：`visibilitychange` 那条 effect 是空依赖，拿不到新闭包。
   * （渲染期赋值，和 `buildPrefetchRef` 同一套做法）
   */
  const pushChainRef = useRef(pushChainNow)
  pushChainRef.current = pushChainNow

  /*
   * 音源清单变化（导入 / 删除 / 启停 / 加载状态变化）时重推一次原生链表：
   *  · 用户删光或停用所有音源后，原生手里不能还留着上一轮的隐藏兜底脚本；
   *  · 新导入的脚本 / 远端更新后的内置兜底也要尽快生效。
   * 体检排序变化（health）不改 sources/status/enabled，指纹相同不会触发。
   */
  useEffect(() => {
    if (!isIOS || typeof window === 'undefined') return
    let timer: number | undefined
    let lastFp = ''
    const fpOf = () => {
      const states = sourceManager.list().map(s => `${s.id}:${s.status}`).join(',')
      return `${states}|${sourceManager.enabledIds().join(',')}`
    }
    const unsub = sourceManager.subscribe(state => {
      if (state.loading) return
      const fp = fpOf()
      if (fp === lastFp) return
      lastFp = fp
      window.clearTimeout(timer)
      timer = window.setTimeout(() => { void pushChainRef.current() }, 400)
    })
    return () => {
      unsub()
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [isIOS])

  useEffect(() => {
    /*
     * 只有 iOS 需要：桌面 JS 永远活着，安卓是 Kotlin 引擎自己接歌。
     * 在安卓上白调一次只会得到「没有这条命令」，没必要。
     */
    if (!isIOS) return
    let cancelled = false
    /*
     * 防抖：切歌单时队列会连着变好几次（先清空再填），
     * 500ms 把这一串压成一次推送。
     */
    const timer = window.setTimeout(() => { if (!cancelled) void pushChainRef.current() }, 500)
    return () => { cancelled = true; window.clearTimeout(timer) }
    /*
     * 注意这里**没有 `queueState.index`**。
     *
     * 这张表是整张歌单，原生自己按当前下标找位置，所以下标怎么跳都不需要
     * 重推。加进来就等于每换一首歌序列化一张完整歌单（几千首 = 几 MB），
     * 后台接歌还没出问题，前台先卡成幻灯片了。
     */
  }, [queueState.queue, queueState.repeat, queueState.order, onlineQuality])

  /*
   * 切后台 / 熄屏前最后一搏：`visibilitychange` 是页面彻底被冻住之前**还能跑完
   * 的最后一个同步钩子**。这里再递一次整表，把「刚点开就锁屏」这种最常见的情况
   * 兜住；取链是异步的，能不能跑完看运气，但试一次不亏。
   *
   * 回到前台那一半是「对账」：原生可能已经自己往后接了两三首（后台期间 JS 冻着，
   * 那些 `player://state` 帧要么堆着要么丢了）。立刻问一次原生现在放到第几首，
   * 把队列下标追上去——不然用户切回来看到的就是「歌在响、封面还在上一首」，
   * 得等下一条 2 秒看门狗才纠正。
   */
  useEffect(() => {
    if ((!isAndroid && !isIOS) || typeof document === 'undefined') return
    const syncNow = () => {
      void bridge.playerState().then(st => {
        syncNativeIndexRef.current(st)
        const cur = snapRef.current
        /* 播放态/进度也顺手纠一次：事件流断过的话，界面会停在曲终那一刻 */
        if (st.playing !== cur.playing) {
          commitSnapshot({ ...cur, playing: st.playing, position: st.position > 0 ? st.position : cur.position })
        }
      }).catch(() => { /* 问不到就算了 */ })
    }
    const onVis = () => {
      if (document.visibilityState === 'hidden') {
        /*
         * 记下「切后台时还在取链」这一轮：WKWebView 冻住后 promise / 定时器都停在
         * 半空，回前台要靠它认出冻结残值（见 reconcileFrozenLoad）。
         */
        if (loadingRef.current || pendingIndex.current != null) {
          frozenLoad.current = {
            seq: onlineSeq.current,
            index: pendingIndex.current ?? loadIndex.current ?? curLoad.current?.index ?? queueRef.current.index,
            at: Date.now(),
          }
        }
        /*
         * 两条路一起走，因为它们死后**互相不能替代**：
         *   · 原料表（native_chain）：同步拼、同步发，冻结前一定落得下；
         *     原生靠它现场取链，是「无限后台」的底座。
         *   · 直链表（buildPrefetch）：要 await 取链，冻结后就跑不完，
         *     能递几首算几首——有它曲终就不用等取链。
         */
        void pushChainRef.current()
        void buildPrefetchRef.current(queueRef.current)
        return
      }
      /*
       * 回前台：若后台时还有取链在飞 / 原生待播目标，先走统一收口（采纳原生
       * 接管结果、或按本轮目标重试），别让旧 `pendingIndex`/`loadingRef` 把对齐
       * 挡到 20 秒后，再让冻结的 promise reject 触发 loadfail/跳歌。
       */
      const staleLoad = loadingRef.current && Date.now() - loadAtWall.current > 12_000
      if (frozenLoad.current || staleLoad) {
        void reconcileFrozenRef.current('visible').then(handled => {
          if (handled) return
          if (!loadingRef.current && pendingIndex.current == null) syncNow()
        }).catch(() => { /* 问不到就算了 */ })
        return
      }
      syncNow()
    }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])

  /* ---------------- 把手边这几首提前落盘（停着的时候最该干这事） ---------------- */
  const warmSeq = useRef(0)
  /**
   * 预缓存「接下来会放的几首」。
   *
   * 用户的原话：「歌曲暂停以后，好像后面的就不会加载了，按道理加载应该在他
   * 暂停的时候更应该抓紧时间加载」。他说的对：
   *
   *   · 正在放的时候，带宽要留给**当前这首**（`warmCache` 那 6 秒延迟就是这个
   *     道理）——再多开几条下载，用户听到的是「卡一下、声音断了」；
   *   · 暂停的时候声音停了、带宽全闲、网络刚热起来，这是唯一「多下几首也不会
   *     被骂」的窗口。等再点播放，下一首已经在本机了，切歌就是秒切。
   *
   * 所以两档：暂停 → 连下 3 首、1.2 秒后起手；播放中 → 只补 1 首、12 秒后起手。
   * 只做在线曲（本地文件不需要缓存），失败静默（真放的时候会重新取链）。
   */
  useEffect(() => {
    if (!bridge.isNative) return
    if (!currentTrack(queueState)) return
    const seq = ++warmSeq.current
    /*
     * **只补下一首，播放和暂停都一样。**
     *
     * 这里以前是「暂停时连下 8 首、播放中补 1 首」，理由是「暂停时带宽闲着，
     * 多下几首下次切歌就秒切」。真机上的代价是：8 首整曲串行下载要跑几十秒，
     * 用户随手按了播放，**正在下载的那一首不会让路**（`warmCache` 只是一次
     * 阻塞式 download，中途不可取消），于是正在听的这首开始卡、缓冲走走停停。
     * 用户 2026-11-15 的原话：「预加载太多了，导致卡顿，顶多预加载下一首」。
     *
     * 现在的分工：
     *   · 当前这首 —— 出链成功就顺手落盘（见 startLoad 里的 `warmCache`，延迟 6 秒）；
     *   · 下一首   —— 这里补，播放中 12 秒后起手、暂停时 1.2 秒后起手；
     *   · 再往后   —— 一朵都不碰，真放到它时再取一次链（现在有预告表 2 首兜底）。
     */
    const ahead = 1
    const delay = snapshot.playing ? 12000 : 1200
    const seen = new Set<string>()
    const timer = window.setTimeout(() => {
      void (async () => {
        let walk = queueState
        for (let k = 0; k < ahead; k++) {
          const n = advance(walk)
          if (!n) break
          walk = n
          if (seq !== warmSeq.current) return
          const nt = walk.queue[walk.index]
          /* 单曲循环会连着给同一首，去过重再说 */
          if (!nt || !isOnlineTrack(nt) || seen.has(nt.id)) continue
          seen.add(nt.id)
          try {
            /* 已经有缓存的别再去要一次直链：既慢又快被平台限流 */
            if (await hasCachedAudio(nt.id)) continue
            if (seq !== warmSeq.current) return
            /* 同预告表：用户还在滑/切歌时别插队（一次取链就是三条请求的连锁） */
            await waitIdle(700)
            if (seq !== warmSeq.current) return
            const r = await resolvePlayUrl(nt, { cancel: () => seq !== warmSeq.current })
            /* await：串行落盘，避免暂停期间开一堆下载（恢复播放时抢带宽） */
            await warmCache(nt.id, r.url, 0, undefined, `${r.platformName}/${r.sourceName}`)
            if (seq !== warmSeq.current) return
          } catch { /* 取不到就算了，等真放到它的时候再取一次 */ }
        }
      })()
    }, delay)
    return () => window.clearTimeout(timer)
  }, [queueState.index, queueState.queue, queueState.repeat, queueState.order, snapshot.playing])

  /* 元数据里这几个字段都要进依赖：冷启动时封面是**后来补**的（见下面的封面补全），
     只在 currentId/playing 变化时推的话，通知栏那张卡会一直停在「应用图标 + 疏音」。 */
  const metaTrack = currentTrack(queueState)
  /*
   * 封面落盘缓存的变化版本：离线时原生拿 CDN 直链只会失败（通知/锁屏黑封面），
   * 所以 meta 里的 cover 要优先换成本地路径；缓存是异步补的（boot 载索引、
   * rememberCover 1.5s 后落盘），落盘完成版本号 +1，靠它在依赖里触发重推。
   */
  const cacheVer = mediaCacheVersion()
  /**
   * 上一次推给系统卡的是哪一首。
   *
   * 切歌那一拍，`snapshot.position` / `snapshot.duration` **还是上一首的**——原生
   * 新曲的状态要等下一拍才对账回来。拿它们去推卡，卡上就成了三首歌的缝合：
   * 标题是新歌、时长和进度是旧歌。2026-12-03 的日志里抓到了实锤：
   *
   *   `smtc: apply "南方姑娘" playing=false pos=1.9/252.0`
   *
   * 南方姑娘 332 秒，252 是上一首「New Boy」的时长，1.9 是再往前那首停下的秒数。
   * 锁屏/灵动岛上看到的「歌名换了、进度乱跳」（用户说的「进度条的进度没变」
   * 「歌曲错乱」）有一部分就是这条推上去的。
   *
   * 判据只用「是不是同一首」：换歌第一拍位置归零、时长用队列里的元数据；
   * 同一首之内照旧信 `snapshot`（那是原生的真值，切歌后一拍就对上了）。
   */
  const metaIdRef = useRef('')

  useEffect(() => {
    if (!bridge.isTauri && !isAndroid) return
    const t = currentTrack(queueState)
    /*
     * 队列空了就**别再推空 meta**。
     *
     * 以前这里无条件推，title/artist 全是空串。原生照着它建通知：标题回落到
     * 「疏音」、封面大图没有、动作按钮照旧六个——MIUI 上就是一块白板
     * （用户：「播放列表为空时，小米的状态栏会显示白的一片」）。
     * 现在没有曲目就不推，让原生那边按「没东西可放」收摊。
     */
    if (!t) {
      /*
       * 桌面（Windows SMTC）：照旧推一次空值——Rust 那边收到空标题就把系统媒体浮层清掉。
       * 安卓：**一句都不推**。推空标题过去，原生会照着它建一张没有封面、没有文字、
       * 却带着六个按钮的通知，MIUI 渲染出来就是一块白板。
       */
      if (bridge.isTauri) {
        void bridge.invoke('smtc_update', { title: '', artist: '', album: '', playing: false, cover: '', fav: false }).catch(() => {})
      }
      return
    }
    const sameTrack = metaIdRef.current === t.id
    metaIdRef.current = t.id
    /*
     * 光「是不是同一首」挡不住串味。
     *
     * 2026-12-03 batch6 实测：
     *   apply "滴嗒" playing=true  pos=0.0/235.0     ← 换歌第一拍，对
     *   apply "滴嗒" playing=false pos=195.9/256.3   ← 两秒后，又串回鼓楼
     * 第二次推送是 `playing` 变了触发的，此时原生状态帧还是**上一首**的
     * （256.3 = 鼓楼、235 = 滴嗒），id 已经相同所以 firstShot 判不出来。
     * 用时长反查这一帧属不属于当前曲：差 5 秒以上就是别人的帧，位置归零、
     * 时长取队列元数据，宁可让卡片停在 0 秒，也别让它显示别人的进度。
     */
    const wantDur = t.duration || 0
    const snapFresh = wantDur <= 0 || snapshot.duration <= 0
      || Math.abs(snapshot.duration - wantDur) <= 5
    void bridge.invoke('smtc_update', {
      title: t.title ?? '',
      artist: t.artist ?? '',
      album: t.album ?? '',
      playing: snapshot.playing,
      cover: cachedCoverPath(t.cover) ?? normalizeCoverUrl(t.cover) ?? '',
      fav: curFavOn,
      /*
       * 锁屏「正在播放」卡片靠这两个画进度条。
       *
       * 只在切歌 / 暂停 / 恢复时推一次——系统拿「已播秒数 + 播放速率」自己走秒。
       * 每秒推一次不但没必要，还会让后台被节流的 App 把卡片卡在某一秒不动。
       *
       * 但「只推一次」也有代价：推的那一帧必须是**这一首**的值（见上面 metaIdRef）。
       */
      position: sameTrack && snapFresh ? snapshot.position : 0,
      duration: sameTrack && snapFresh && snapshot.duration > 0 ? snapshot.duration : wantDur,
    }).catch(() => { /* 系统媒体会话不可用不影响播放 */ })
    /*
     * 留痕：通知栏「切了歌但信息不跟」时，最需要分清的是
     *   · 前端根本没推（这条不出现）→ 是 `currentId` 没变，队列下标没动；
     *   · 推了但原生没吃（原生侧有 `meta <-` 那条，成对看）。
     */
    void bridge.trace(`meta push "${t.title ?? ''}" idx=${queueState.index}`)
  }, [currentId, snapshot.playing, curFavOn, cacheVer,
      metaTrack?.title, metaTrack?.artist, metaTrack?.album, metaTrack?.cover])

  /*
   * 悬浮歌词（安卓）：推「当前句 + 下一句 + 本句唱到哪儿」给原生，由服务的悬浮窗画。
   *
   * 2026-11-01 用户要求「像电脑端那样上下两行、唱到哪个字染哪个字」，所以推的形状
   * 从一句 text 变成四个字段：
   *   · cur / next —— 上下两排的字（next 为空时原生只画一行）；
   *   · prog      —— 本句进度 0~1，原生按字数逐字染色；
   *   · flip      —— 行序号奇偶，决定哪一排在上（KTV 那种斜对角轮换）。
   * 进度每 250ms 的心跳都会推一次（原生只在悬浮窗开着时才会重绘），
   * 但把 prog 量化到 1%，否则一首歌要发几万次无意义的重复包。
   */
  const lastFloat = useRef('')
  /**
   * 整首歌词的时间轴 → 原生（每首歌只推一次）。
   *
   * 锁屏播放页的歌词以前靠下面那条 250ms 的 `float_lyric` 推「当前句」，中间压着
   * React 的提交阈值（位置跨过半秒才提交一次）和浏览器对不可见页面的定时器节流——
   * 两段延迟叠起来，金线比歌声慢半句到一句（用户：「歌词跟不上歌曲的进度」）。
   * 现在把整张表交给原生，让它拿 `currentPosition` 自己算，误差只剩一拍（≤250ms）。
   * 一张表几十行、换歌才发一次，代价可以忽略。
   */
  const lastTimeline = useRef('')
  useEffect(() => {
    /*
     * iOS 也推：桌面歌词（画中画）那一句以前靠前端每句推一次，App 一进后台 JS
     * 就被冻住，词停在那一刻。原生拿到整张表就能自己算（见 ios_media）。
     */
    if (!isAndroid && !isIOS) return
    /* 切歌立刻清空：新歌开头几秒不该还唱着上一首的歌词 */
    lastTimeline.current = ''
    /* 显式带上空归属：三个参数永远齐全，省得各端对「缺字段」的处理不一致 */
    void bridge.invoke('lyric_timeline', { lines: [], title: '', artist: '' }).catch(() => {})
  }, [currentId, isAndroid, isIOS])
  useEffect(() => {
    if (!isAndroid && !isIOS) return
    const lines = lyrics?.lines ?? []
    if (!lines.length) return
    /*
     * 这份词属于哪首歌，必须一起送过去。
     *
     * 后台自动接歌时前端 JS 冻着、推不了表，原生得靠这个归属键判断
     * 「手里那张表还是不是这一首的」——判不出来就只能拿上一首的词按
     * 新歌的秒数取句，卡上出现「第二行是新歌、第一行是上一首的词」
     * （用户 2026-12-05 截图）。清表那条不带归属：空表本身就是「不知道」。
     */
    const t = currentTrack(queueState)
    /*
     * 归属键必须是真的。
     *
     * 队列还没同步好时 `currentTrack` 会返回 null，以前这里就推过去一条
     * `title: ''` —— 原生把「这张表」记在 (`''`,`''`) 名下，下一次换歌
     * `bind_lyrics` 一看 key 不对就**把表清掉**，卡上只剩歌名歌手。
     * 宁可这次不推（表还是上一首的，下一拍会重推），也不要把归属写坏。
     */
    if (!t || !t.title.trim()) return
    const head = lines[0]
    const tail = lines[lines.length - 1]
    /* id 也进签名：两首歌行数/首尾句恰好一样时，不能因为签名相同就漏推 */
    const sig = `${t?.id ?? ''}|${lines.length}|${head?.time ?? ''}|${head?.text ?? ''}|${tail?.time ?? ''}`
    if (sig === lastTimeline.current) return
    lastTimeline.current = sig
    void bridge.invoke('lyric_timeline', {
      lines: lines.map(l => ({ t: l.time, x: l.text ?? '' })),
      title: t?.title ?? '',
      artist: t?.artist ?? '',
    }).catch(() => { /* 推不过去只是退回老路（前端推当前句），不影响播放 */ })
    /* 真机上没有 logcat 可看：留个记号，排查「锁屏歌词不动」时一眼就知道表有没有送到 */
    try { localStorage.setItem('__tl', `${lines.length}|${Date.now()}`) } catch { /* 隐私模式写不进去 */ }
  }, [lyrics, queueState, isAndroid, isIOS])
  useEffect(() => {
    if (!isAndroid) return
    const lines = lyrics?.lines ?? []
    const at = lyricAt(lyrics, snapshot.position)
    const i = at ? lines.findIndex(l => l.time === at.time && l.text === at.text) : -1
    const nx = i >= 0 ? lines[i + 1] : undefined
    /* 句长：用下一句的时间当本句时长；最后一句没有下一句就按 4 秒算 */
    const span = at ? Math.max(0.4, (nx ? nx.time : at.time + 4) - at.time) : 0
    const prog = at ? Math.min(1, Math.max(0, (snapshot.position - at.time) / span)) : 0
    /*
     * 锁屏播放页铺多行要的是「当前句 ±3」的上下文（和 `NowPlaying.AROUND_*` 对齐）。
     * 只推 7 条短字符串、而且只有换句才变（下面按 payload 判重），代价可以忽略；
     * 全量歌词不推——一首歌几千行，250ms 一次会把桥打满。
     * 当前句还没到（前奏）时 i<0，全部填空串，锁屏上就显示歌名。
     */
    const AR = 3
    const around: string[] = []
    for (let k = -AR; k <= AR; k++) {
      const j = i + k
      around.push(i >= 0 && j >= 0 && j < lines.length ? (lines[j].text ?? '') : '')
    }
    const payload = {
      cur: at?.text ?? '',
      next: nx?.text ?? '',
      prog: Math.round(prog * 100) / 100,
      flip: i % 2 === 1,
      /* 暂停时浮窗上的播放键要换成 ▶，所以状态也得跟着推。
         **`snapshot.playing` 必须进依赖**：暂停之后位置不再变化、歌词也不变，
         这个 effect 不重跑就一次都推不出去——浮窗上那颗键一直停在 ⏸
         （用户：「点击暂停，确实会暂停，但是图标不会切换」）。
         原生侧现在也会自己按真实播放状态刷图标（见 FloatingLyrics.setPlaying），
         这条推送是第二道保险。 */
      playing: snapshot.playing,
      title: currentTrack(queueState)?.title ?? '',
      around,
    }
    const key = JSON.stringify(payload)
    if (key === lastFloat.current) return
    lastFloat.current = key
    void bridge.invoke('float_lyric', payload).catch(() => { /* 悬浮窗未授权时原生直接忽略 */ })
  }, [lyrics, snapshot.position, snapshot.playing, currentId])

  useEffect(() => {
    if (!currentId) { setLyrics(null); setLyricsLoading(false); return }
    let alive = true
    const t = currentTrack(queueState)
    if (!t) { setLyrics(null); setLyricsLoading(false); return }
    setLyricsLoading(true)
    // 在线歌词可能长时间不返回：兜一个上限，别让界面永远停在「正在读取歌词…」
    const guard = window.setTimeout(() => { if (alive) setLyricsLoading(false) }, 6000)
    /*
     * 拿不到歌词就**再要两次**，不要一次就判死。
     *
     * 平台歌词接口是第三方，偶发限流 / 长尾超时很常见；以前这里只在
     * `currentId` 变化时跑一次，那一次失败就等于这首歌永久「暂无歌词」——
     * 用户看到的就是「点歌单播放，有时候没有歌词」。现在空结果会隔一会儿
     * 重试一次（重试要绕过空结果记录，见 `loadLyrics` 的 `retry`）。
     *
     * 节奏：第 2 次 +1.2s（还留着 loading，别闪一下「暂无歌词」），
     * 第 3 次 +3.5s（这时先放掉 loading，让用户看到真实状态，
     * 万一这次拿到了再无缝换成歌词）。
     */
    const RETRY_AT = [1200, 3500]
    let tries = 0
    let timer = 0

    const run = (): void => {
      tries += 1
      const retry = tries > 1
      lyricsFor(t, retry)
        .then(d => {
          if (!alive) return
          if (d.lines.length || d.plain.trim()) {
            window.clearTimeout(guard)
            window.clearTimeout(timer)
            setLyrics(d)
            setLyricsLoading(false)
            return
          }
          if (tries <= RETRY_AT.length) {
            // 排下一次的时候已经是最后一轮了：先放掉 loading，让界面回到真实状态
            if (tries === RETRY_AT.length) setLyricsLoading(false)
            timer = window.setTimeout(run, RETRY_AT[tries - 1])
            return
          }
          window.clearTimeout(guard)
          setLyrics(d)
          setLyricsLoading(false)
        })
        .catch(() => {
          // 歌词读取失败也必须收尾，否则界面会一直卡在「正在读取歌词…」
          if (!alive) return
          if (tries <= RETRY_AT.length) {
            timer = window.setTimeout(run, RETRY_AT[tries - 1])
            return
          }
          window.clearTimeout(guard)
          setLyrics(null)
          setLyricsLoading(false)
        })
    }
    run()
    return () => { alive = false; window.clearTimeout(guard); window.clearTimeout(timer) }
  }, [currentId])

  /*
   * 封面预热：换歌就先把封面图**解码**掉。
   *
   * 播放页背景是「同一张封面铺满整屏 + 18px 模糊」，而它平时是 opacity:0
   * 藏着的——浏览器根本不解码。第一次点开播放页那一帧才现解一张 500×500 的
   * jpg（小程序里的缩略图只有 44px，另一份解码结果不能复用），于是「第一次打开
   * 特别卡、之后再开就好了」：卡的是解码，不是样式。这里在换歌时就 decode()，
   * 打开那一刻只剩合成。
   *
   * 顺带把队列里下一首也热一下，切歌时同理。`decode()` 在旧 WebView 上会 reject
   * （跨域/已缓存），忽略即可——最多退回原来的「打开时再解」。
   */
  useEffect(() => {
    if (!currentId) return
    const q = queueState.queue
    const i = q.findIndex(x => x.id === currentId)
    const urls = [q[i]?.cover, q[i + 1]?.cover].filter(Boolean) as string[]
    for (const url of urls) {
      const img = new Image()
      img.decoding = 'async'
      img.src = url
      void img.decode?.().catch(() => { /* 解不了就算了，别抛 */ })
    }
  }, [currentId, queueState.queue.length])

  /*
   * 封面补全：老队列快照里的在线曲目 `cover` 是 null（当年落盘没存这个字段，
   * 酷狗歌单详情那边也压根没解析出封面），播到它的时候顺手补一次，
   * 拿到就写回队列项——不补的话播放页/播放条永远是渐变占位 + 音符图标。
   */
  useEffect(() => {
    if (!currentId || !currentId.startsWith('online:')) return
    const t = currentTrack(queueState)
    if (!t || t.cover) return
    let alive = true
    void coverForTrack(t).then(url => {
      if (!alive || !url) return
      setQueueState(q => ({
        ...q,
        queue: q.queue.map(x => (x.id === t.id ? { ...x, cover: url } : x)),
      }))
    }).catch(() => { /* 补不到就保持渐变色，别抛到界面上 */ })
    return () => { alive = false }
  }, [currentId])

  /*
   * 整队补图：光补「当前这首」不够——播放列表里其余那些在线曲目照样是空封面，
   * 用户看到的就是「有的封面出来了、有的没有」。
   *
   * 根因在入库那一步：酷狗歌单详情（`special/song`）对 80/90 年代那批老歌
   * 压根不给 album_img / union_cover，`toLocalTrack` 只能写成 cover:null。
   * 搜索接口反而有图，所以这里用 `coverForTrack`（先查注册表，未命中才搜一次）
   * 按歌名+歌手补回来，拿到就写回队列项——队列快照会把 cover 一起存下来，
   * 下次启动不必再补。
   *
   * 限并发 3：一次二十几个请求打出去，平台会限速，反而更慢。
   */
  const coverKey = useMemo(
    () => queueState.queue.map(t => (t.cover ? '1' : '0')).join(''),
    [queueState.queue],
  )
  useEffect(() => {
    const missing = queueState.queue.filter(t => !t.cover && t.id.startsWith('online:'))
    if (!missing.length) return
    let alive = true
    let cursor = 0
    const worker = async () => {
      while (alive) {
        const i = cursor++
        if (i >= missing.length) return
        const t = missing[i]
        try {
          const url = await coverForTrack(t)
          if (!alive || !url) continue
          setQueueState(q => ({
            ...q,
            queue: q.queue.map(x => (x.id === t.id ? { ...x, cover: url } : x)),
          }))
        } catch { /* 补不到就保持渐变色，别抛到界面上 */ }
      }
    }
    for (let k = 0; k < 3; k++) void worker()
    return () => { alive = false }
    // coverKey 变化（补到一张 / 换队列）时重算；队列数组本身每次都变，不能当依赖
  }, [coverKey])

  const reloadLyrics = useCallback((force = false, q?: { title?: string; artist?: string }) => {
    const t = currentTrack(queueState)
    if (!t) return
    setLyricsLoading(true)
    /*
     * 用户手动指定了歌名 / 歌手（搜索表单里填的）：直接按这个名字去 lrclib 搜。
     * 平台的歌词接口是按歌曲 id 查的，用户改名字就是要绕开平台上那份错的数据。
     */
    const job = q
      ? forceOnlineLyrics(t, q)
      : isOnlineTrack(t)
        ? lyricsFor(t, true)
        : force ? forceOnlineLyrics(t) : loadLyrics(t, { retry: true })
    void job
      .then(d => { setLyrics(d); setLyricsLoading(false) })
      .catch(() => { setLyrics(null); setLyricsLoading(false) })
  }, [queueState])

  /**
   * 上一次落盘的队列签名（id 顺序）。
   * 切歌只改 index、不改队列——不做这个判断的话每切一首都要把整条队列
   * 序列化一遍写进存储，几百首的队列会明显卡一下。
   */
  const queueSig = useRef('')

  useEffect(() => {
    // 恢复完成前不回写：首帧的空队列会把上次的曲单冲掉
    if (!hydrated.current) return
    const sig = queueState.queue.map(t => t.id).join('\u0001')
    if (sig !== queueSig.current) {
      queueSig.current = sig
      /*
       * 队列里的歌钉在注册表里（`online.songs` 只保留最近 300 条）。
       * 不钉的话，隔几天再打开，这些歌的「搜索信息」早被新搜索挤出去了，
       * 恢复播放就会弹「这首歌的搜索信息已过期」——用户看到的是
       * 「每次打开都提示音源问题，但去歌单里点同一首又能播」。
       */
      pinSongs(queueState.queue.map(t => t.id))
      void settings.set(KEYS.queueIds, queueState.queue.map(t => t.id))
      /*
       * 同时存一份完整曲目快照。
       * 只存 id 的话，在线曲目（`online:平台:id`）重启后无处还原，
       * 会被曲库 map 过滤掉——播放列表就空了。本地曲目也一起存，
       * 曲库还没扫完 / 文件被移走时照样能显示歌名歌手。
       */
      void settings.set(KEYS.queueTracks, queueState.queue)
    }
    void settings.set(KEYS.repeat, queueState.repeat)
    const t = currentTrack(queueState)
    if (t) {
      void settings.set(KEYS.lastTrackId, t.id)
      void settings.set(KEYS.lastTrackLabel, `${t.title} · ${t.artist}`)
    }
  }, [queueState])

  /**
   * 播放进度 / 播放态定时落盘（2.5s 一次）。
   * 关窗口只是收进托盘，真正退出走托盘「退出」——那条路径没有 beforeunload，
   * 所以不能只在卸载时保存。
   */
  useEffect(() => {
    const flush = () => {
      const s = snapRef.current
      void settings.set(KEYS.lastPosition, Math.round(s.position))
      void settings.set(KEYS.wasPlaying, s.playing)
    }
    const id = window.setInterval(flush, 2500)
    const onHide = () => { if (document.visibilityState === 'hidden') flush() }
    window.addEventListener('beforeunload', flush)
    document.addEventListener('visibilitychange', onHide)
    return () => {
      window.clearInterval(id)
      window.removeEventListener('beforeunload', flush)
      document.removeEventListener('visibilitychange', onHide)
      flush()
    }
  }, [])

  /* 提示自动消失 */
  useEffect(() => {
    if (!lastError) return
    /*
     * **这里不再负责「自动跳下一首」。**
     *
     * 以前本地坏文件靠这条 effect 排 700ms 一跳（`failCount` 连挂 3 次停手），
     * 在线曲目靠 `startLoad` 的 catch 排 3 秒一跳——两条独立的跳转路径，
     * 谁也不管谁，用户按了暂停也照样跳（2026-11-22 反馈）。
     * 现在所有「这首放不了」统一交给 `salvage`：先重载一次，再跳，且只在
     * 用户没有按停的时候动手。这里只保留「提示会自己消失」。
     */
    const hide = window.setTimeout(() => setLastError(null), 8000)
    return () => clearTimeout(hide)
  }, [lastError])

  /* 真的出声了：把「连续失败」和「自救记录」清零 */
  useEffect(() => {
    if (snapshot.playing) {
      pullFail.current = 0
      rescue.current = { key: '', n: 0 }
      /* 连跳护栏也解锁：这首出声说明机器是活的，之前的跳都是正常的死歌跳 */
      skipBurst.current = { n: 0, halted: false }
      /* 出声了就说明这首能放：歌词位上那句「加载失败」必须当场撤掉 */
      setTrackError(null)
      /*
       * **不清 `deadKeys`。**
       *
       * 这首能放不代表刚标死的那首能放。清了的话会形成死循环：
       * A 坏 → 跳 B → B 一出声就把 A 的标记抹掉 → 再轮回到 A 又试一遍 → 又坏。
       * 只有用户重新点名（`resumeIntent`）或网络回来（`netBack`）才允许重试旧曲。
       */
    }
  }, [snapshot.playing])

  /* 卸载时把「3 秒后下一首」的倒计时收掉，别在组件没了之后调 setQueueState */
  useEffect(() => () => window.clearTimeout(skipTimer.current), [])

  /* 「已自动降档 / 已切平台」这种浅提示自己消失，不需要用户点关闭 */
  useEffect(() => {
    if (!onlineNotice) return
    const t = window.setTimeout(() => setOnlineNotice(null), 6_000)
    return () => window.clearTimeout(t)
  }, [onlineNotice])

  const clearError = useCallback(() => { setLastError(null); setTrackError(null) }, [])

  /**
   * 用户按「停止」：真的把机器停下来。
   *
   * 为什么需要它（2026-11-22 iOS 实测反馈）：一首播不了的歌会让前端自己排两条
   * 自动动作——「6 秒后重试（共两次）」和「3 秒后自动切下一首」。两条都排在
   * `startLoad` 的失败分支里，跟界面上那条红提示**没有联动**：用户点「关闭」
   * 只是把文字收掉，几秒后它又自己开始加载、又失败、又跳下一首，一串歌排着队
   * 转圈，而他没有任何按钮能让它停。这里一次性把这几样都掐掉：
   *   · 定时器（自动跳歌 / 自动重试 / 转圈兜底）；
   *   · 在途的取链结果（`onlineSeq` 递增后，回来那一轮自己作废）；
   *   · 迟到的 `play_url`（`bumpEpoch` + `autoCancel`，原生也强制静音）；
   *   · 原生的播放器（`stop`）。
   * 之后要听歌就正常点一首，`resumeIntent()` 会把暂停锁解开。
   */
  const stopPlayback = useCallback(() => {
    autoCancel.current = true
    bumpEpoch()
    onlineSeq.current += 1
    window.clearTimeout(skipTimer.current)
    skipTimer.current = 0
    window.clearTimeout(resumeGuard.current)
    resumeGuard.current = 0
    failRetry.current = null
    retryTries.current = { key: '', n: 0 }
    playWant.current = null
    /* 用户主动停止：兜底这套「标死 / 自救」记录全部作废，下一次点歌是全新的开始 */
    deadKeys.current.clear()
    rescue.current = { key: '', n: 0 }
    skipBurst.current = { n: 0, halted: false }
    stall.current = { key: '', pos: -1, at: 0, n: 0 }
    errSeen.current = { key: '', text: '', at: 0 }
    /*
     * 「已加载」这一笔要抹掉：原生那边刚被 stop 掉了，播放器已经不在。
     * 留着它，用户再点播放会走「原生手里就是这首 → 一个 resume 就够了」那条捷径，
     * 而 resume 落到一个没有音源的播放器上什么都不会发生 —— 又一次「点了没反应」。
     */
    loadedRef.current = null
    nativeSrc.current = null
    pendingIndex.current = null
    stopLoading()
    snapRef.current = { ...snapRef.current, playing: false }
    setSnapshot(s => (s.playing ? { ...s, playing: false } : s))
    setLastError(null)
    setTrackError(null)
    void bridge.trace('stop user')
    void bridge.stop()
  }, [bumpEpoch, stopLoading])

  /* ---------------- 动作 ---------------- */

  const playList = useCallback((tracks: LocalTrack[], index: number) => {
    /* 用户点了「播放全部 / 播这首」= 明确要听：解开暂停锁（见 resumeIntent） */
    resumeIntent()
    const st = playTracks(queueRef.current, tracks, index)
    const { event: _e, ...rest } = st
    const t = rest.queue[rest.index]
    if (!t) return
    lastPlayedIndex.current = rest.index
    loadedRef.current = trackKey(t)
    resumePos.current = 0
    commitQueue(rest)
    /*
     * **换歌单这一拍就把原生那张预告表清空**（同步 IPC，不等下一轮取链）。
     *
     * 用户点「播放全部」时一定在前台，这一句发得出去；而下一轮 `buildPrefetch`
     * 要 await 取链，点完就熄屏的话它可能整轮卡在后台。
     * 旧表留着会怎样：原生曲终按 `base=旧下标` 的表接歌 —— 新队列从 0 起、
     * 旧表每一项都大于 0，`take_next_prefetch` 里「摘掉 ≤ cur」一条都摘不掉，
     * 队头被当成本队列的下一首，**声音是上一张歌单的歌**（2026-12-04 用户报的
     * 「音频和歌曲信息对不上」）。原生侧也已加 `base > cur` 整表作废兜底。
     */
    void bridge.invoke('next_prefetch', { items: [], base: null }).catch(() => { /* 桌面端没有这条命令 */ })
    pfQueueFp.current = rest.queue.map(x => x.id).join(',')
    /* 取链原料同理：旧的原料是上一张歌单的歌，下标会和新队列撞上（见 clearChain） */
    clearChain()
    startLoad(t, rest.index, { why: 'list' })
  }, [clearChain])

  /**
   * 单曲播放：**插到当前播放的下一首**再播，不替换队列。
   *
   * 用户定的规则（2026-11）：
   *   · 歌单里点一首 → 整个歌单替换队列（走 `playList`，不是这里）；
   *   · 搜索里点单曲 → 只把这首歌塞进「正在播的下一首」，原来的队列继续留着；
   *   · 点「下一首」按钮 → 只换歌，队列一动不动。
   *
   * 以前是「不在队列就追加到末尾」：搜一首听一首，队列越拖越长，
   * 而且听完这首要等中间几十首放完才轮得到它后面那首。
   */
  const playOne = useCallback((track: LocalTrack) => {
    /* 用户点名要这首歌：解开暂停锁（见 resumeIntent） */
    resumeIntent()
    const q = queueRef.current
    const at = q.queue.findIndex(t => t.id === track.id)
    // 已经在队列里：跳过去就行，别插入重复的一条
    const nextState: QueueState = at >= 0
      ? { ...q, index: at }
      : (() => {
        const base = enqueue(q, track, 'next')
        return { ...base, index: base.queue.findIndex(t => t.id === track.id) }
      })()
    if (nextState.index < 0) return
    lastPlayedIndex.current = nextState.index
    loadedRef.current = trackKey(track)
    resumePos.current = 0
    commitQueue(nextState)
    startLoad(track, nextState.index, { why: 'one' })
  }, [])

  /**
   * 切歌前先跟原生对一次下标。
   *
   * 为什么要问：窗口收起来（最小化 / 收到托盘）之后，`player://state` 那条 250ms
   * 的帧会被掐掉不发，前端就冻在最后一帧上；而原生手里有预告表，自己一首首往下接。
   * 等用户隔了半小时按锁屏卡 / 媒体键的「上一首」，前端还拿半小时前的下标去算
   * ——2026-11-29 app.log 抓到的就是这一出：前端停在 `idx=2`（用户点过列表第 2 首），
   * 原生已经放到 `idx=14`，一按「上一首」直接切到第 1 首，用户看到的就是「乱切一首」。
   *
   * 只采纳**原生真的挂着一首歌**时的下标：停播时原生报的是 `-1`，不能照抄。
   * 正在取链（`pendingIndex`）时不问：那正是用户刚点名、原生还没认账的窗口。
   */
  const adoptNativeIndex = useCallback(async () => {
    /*
     * 冻结残值先清：挂起前点歌、确认帧没到就锁屏（可能一挂几十分钟），醒来
     * 第一次按键（next/prev）先到这里——pendingIndex/loadingRef 还挂着冻结前
     * 那首的旧账，直接 return 的话这次对账就被**静默跳过**，接着拿 JS 旧下标
     * 算「下一首」＝错跳回听过的歌（2026-12-01 实锤：JS 停在 88、原生在 98，
     * next 加载了 89「童话」）。取链 ≤11s，墙钟 20s 以上的都是残值；
     * 20s 内的照旧挡（真在飞的那一轮）。
     */
    if (pendingIndex.current != null && Date.now() - pendingAt.current > 20_000) {
      pendingIndex.current = null
    }
    if (loadingRef.current) {
      if (Date.now() - loadAtWall.current <= 20_000) return
      stopLoading()
    }
    if (loadingRef.current || pendingIndex.current != null) return
    /* 问原生这一下要等一轮 IPC：回来时**下标已经被别的动作改掉**就不能再采纳它，
       否则连点两下「下一首」会被第一次问到的旧下标拽回去 */
    const before = queueRef.current.index
    const live = await bridge.playerState().catch(() => null)
    if (!live || typeof live.index !== 'number') return
    if (queueRef.current.index !== before) return
    if (loadingRef.current || pendingIndex.current != null) return
    const i = live.index
    const q = queueRef.current
    if (i < 0 || i >= q.queue.length || i === q.index) return
    /*
     * **只采纳「原生比界面更靠后」的下标。**
     *
     * 原生会自己把队列往后走（曲终接下一首 / 窗口收起时后台接歌），这条对账就是
     * 为它准备的：前端落后了，按 next/prev 之前先追上去。
     *
     * 反过来，「原生比界面还靠前」几乎全是旧账——换歌取链失败 / 正在加载时，
     * 原生仍挂着**上一首**的下标（`playing` 也可能还是 true：旧歌还在响）。
     * 一旦采纳，队列就被拽回去。2026-12-03 app.log 的形状：
     *   点「下一首」→ idx=4 阿勒泰取链失败（原生停在 idx=3 情不自控）
     *   → 3 秒后自动跳 / 用户再点下一首 → 这里把 idx 从 4拽回 3
     *   → 「下一首」永远算出 4 → 反复加载同一首阿勒泰，用户看到「点了没反应」。
     */
    if (i <= q.index) return
    queueRef.current = { ...q, index: i }
    /* 同步写 `lastPlayedIndex`：否则下面那条「队列变化就加载」的 effect 会去加载它 */
    lastPlayedIndex.current = i
    setQueueState(s => (s.index === i ? s : { ...s, index: i }))
    void bridge.trace(`切歌前对齐 idx=${q.index}->${i} (原生)`)
  }, [])

  const next = useCallback((from?: number) => {
    /* 用户按了「下一首」= 想听：解开暂停锁 */
    resumeIntent()
    void (async () => {
      let q = queueRef.current
      if (typeof from === 'number' && from >= 0 && from < q.queue.length) {
        /*
         * 取链失败后的自动跳（2026-11-30 app.log）：必须以**没播成的那首**为
         * 基准算「下一首」。原生此刻装着的还是更早的旧歌（恢复态 / 上一首），
         * `adoptNativeIndex` 会把基准拽回前面——用户点「月亮照山川」(23) 失败，
         * 结果跳到 20「青春」这种**已经听过的歌**，就是这么来的。
         * 失败那首没播成，队列高亮不跟着它走，这里只借它的位置。
         */
        q = { ...q, index: from }
      } else {
        /* 下标可能落后于原生（窗口收起时不收状态帧）：先对齐，再算「下一首」 */
        await adoptNativeIndex()
        q = queueRef.current
      }
      const st = skipNext(q)
      if (!st) return
      const { event: _e, ...rest } = st
      const t = rest.queue[rest.index]
      if (!t) return
      lastPlayedIndex.current = rest.index
      loadedRef.current = trackKey(t)
      resumePos.current = 0
      commitQueue(rest)
      startLoad(t, rest.index, { why: 'next' })
    })()
  }, [adoptNativeIndex])

  /* 取链失败倒计时要能调到「下一首」：`next` 定义在 startLoad 之后，用 ref 转一道 */
  skipToNext.current = next

  /**
   * 跳到「下一个还能试的」曲目——**自动兜底专用**，不是用户按的那个「下一首」。
   *
   * 区别只有一点：它会把 `deadKeys` 里已经确认放不了的曲目一路跳过去。
   * 用户按的「下一首」是如实的下一步（哪怕这首刚失败过，也允许他再试一次）。
   *
   * 整圈都标死 = 不是某一首的问题（断网 / 音源全挂 / 队列里全是过期记录）：
   * 停下来明说一句，比把几百首挨个转圈更有用。`deadKeys` 这时保留，
   * 等用户重新点一首 / 网络恢复再清（见 `resumeIntent`、`netBack`）。
   */
  const skipToPlayable = useCallback((from: number, reason: string) => {
    const q0 = queueRef.current
    const n = q0.queue.length
    if (n <= 1) {
      /*
       * 只有这一首：跳无可跳。**不要 `stop()`**——
       * 断网 / 平台临时抽风这种情况下，原生手里那台播放器还挂着网络自愈
       * （安卓的 `netWatch`、Rust 的 relay 重试），停掉它就彻底没救了。
       * 留着播放器、把话说清楚：用户点播放会重新走一遍完整加载。
       */
      setLastError('这首暂时放不了：网络或音源没响应，恢复后点播放重试')
      return
    }
    let cur: QueueState = { ...q0, index: Math.max(0, Math.min(from, n - 1)) }
    const start = cur.index
    let jumped = 0
    for (let step = 0; step < n; step++) {
      const st = skipNext(cur)
      if (!st) break
      const { event: _e, ...rest } = st
      /* 绕回起点：整圈都看过了，别再转第二圈 */
      if (rest.index === start) break
      const t = rest.queue[rest.index]
      if (!t) { cur = rest; continue }
      if (deadKeys.current.has(trackKey(t))) { jumped += 1; cur = rest; continue }
      /*
       * **连跳护栏**：这一首「确认放不了」要跳去下一首时先记一笔。
       * 15 秒窗口内连跳 6 首 = 不是歌的问题，是我们自己的系统性故障
       * （引擎死了 / 全部取链通道断掉），照这个节奏会把整张歌单吃空。
       * 一旦熔断就不随窗口自愈，只有真的出声（playing effect 清零）或
       * 用户停止/重新点名才解锁——见 `skipBurst` 注释。
       */
      {
        const b = skipBurst.current
        if (!b.halted) {
          b.n += 1
          if (b.n >= 6) {
            b.halted = true
            void bridge.trace(`skip 连跳熔断 n=${b.n} reason=${reason}`)
            setLastError('连续多首都没放出来，已停止自动切歌；恢复后点播放重试')
            return
          }
        } else {
          void bridge.trace(`skip 熔断生效 reason=${reason}`)
          return
        }
      }
      lastPlayedIndex.current = rest.index
      loadedRef.current = trackKey(t)
      resumePos.current = 0
      commitQueue(rest)
      void bridge.trace(`skip-> idx=${rest.index} from=${from} reason=${reason} dead=${jumped}`)
      startLoad(t, rest.index, { why: `skip:${reason}` })
      return
    }
    /*
     * 整圈都标死了。**停在这里，但把话说清楚**。
     *
     * 「停」本身是必要的：不断往下跳的话，用户看到的是一首接一首地转圈，
     * 音乐始终没有，还耗流量；而且永远停不下来（这就是 2026-11-22 用户报的
     * 「一串歌排着队转圈」）。但必须告诉他为什么，以及下一步该做什么。
     */
    void bridge.trace(`skip-> 整圈都放不了 n=${n} reason=${reason}`)
    setLastError('这一轮的歌都放不了：可能是网络或音源出了问题，恢复后点播放重试')
  }, [commitQueue, startLoad])

  /**
   * 「这一首放不了」的唯一出口。
   *
   * 所有能判出「这首没救了」的地方都往这里送：原生报错（解码失败 / 403 /
   * 直链过期）、加载超时、播放卡死、`play_url` 命令本身失败。
   *
   * 两段式，宁可多给一次机会也不要直接跳：
   *   1. **第一次**：按当前进度重载一遍，`bypassCache` 绕开本地缓存——
   *      坏掉的多半就是落盘的那份（直链过期落下来的半截文件 / 旧档位）。
   *   2. **第二次**：标死，跳到下一首还能试的。
   * 用户按了暂停 / 停止时不接管（`autoCancel`），他想停就停着。
   */
  const salvage = useCallback((reason: string) => {
    const here = curLoad.current
    if (!here) return
    /** 用户最后一下是「停」：不许自作主张再出声 */
    if (autoCancel.current) return
    /*
     * **系统性故障先拦住**（2026-12-17 10:59 实锤）：
     * 播放引擎没起来时 `play_url` 每次都报「sending on a closed channel」，
     * 取链全是好的——如果照下面的两段式走，每一首都会 retry 一次再 skip，
     * 一秒一首把歌单吃空。这不是「这首没货」，一次 skip 都不该发生。
     * 停下来明说，等引擎恢复（原生侧建流失败会自动重试）或用户重开应用。
     */
    if (isFatalReason(reason)) {
      void bridge.trace(`salvage halt idx=${here.index} why=${reason}`)
      setLastError('播放引擎没有起来，暂停自动切歌；重新打开应用可恢复')
      return
    }
    /*
     * 「失败的那首」和「界面高亮的那首」可能已经不是同一首了。
     *
     * 换歌窗口里 `curLoad` 还指着上一首、队列已经被用户/原生挪走；拿旧下标去
     * 重载会把**用户已经切走的那首**又放回来——声音和封面直接分家，比不救更糟。
     * 以界面为准：用户看到的是哪首，就救哪首。
     */
    const q = queueRef.current
    const track = q.index === here.index ? here.track : q.queue[q.index]
    const index = q.index === here.index ? here.index : q.index
    if (!track) return
    const k = trackKey(track)
    /*
     * 一眼就知道救不回来的，别再浪费一轮：
     *   · 本地文件：解码失败 / 文件被删 / 路径失效 —— 重载同一个文件结果一样，
     *     换源重试（`bypassCache`）对本地曲目也毫无意义；
     *   · 明确是「解码不了 / 不是音频」的在线错误 —— 换一条链才有用，
     *     同一份内容重来一遍还是失败。
     */
    const hopeless = !isOnlineTrack(track)
      || /解码|损坏|不是音频|找不到|不存在|无法打开/i.test(reason)
    if (rescue.current.key !== k) rescue.current = { key: k, n: 0 }
    if (rescue.current.n < 1 && !hopeless) {
      rescue.current.n = 1
      const snap = snapRef.current
      /*
       * 从「刚才听到的地方」接着放，别把整首重来一遍。
       * 快到最后几秒了就从 0 开始（否则重载完立刻又 ended，等于白跳一次）。
       */
      const pos = snap.position > 5 && snap.position < Math.max(0, snap.duration - 5) ? snap.position : 0
      void bridge.trace(`salvage retry idx=${index} why=${reason} pos=${pos.toFixed(1)}`)
      setLastError(null)
      setOnlineNotice('这首歌有点问题，已自动换源重试…')
      startLoad(track, index, { why: `salvage:${reason}`, bypassCache: true, startAt: pos })
      return
    }
    /* 救过一次还是不行：这一首确定废了 */
    deadKeys.current.add(k)
    void bridge.trace(`salvage skip idx=${index} why=${reason}`)
    setLastError(null)
    setOnlineNotice('这首暂时放不了，已跳到下一首')
    skipToPlayable(index, reason)
  }, [startLoad, skipToPlayable])

  salvageRef.current = salvage
  skipToPlayableRef.current = (from: number, reason: string) => skipToPlayable(from, reason)

  const prev = useCallback(() => {
    resumeIntent()
    void (async () => {
      await adoptNativeIndex()
      const st = skipPrev(queueRef.current)
      if (!st) return
      const { event: _e, ...rest } = st
      const t = rest.queue[rest.index]
      if (!t) return
      lastPlayedIndex.current = rest.index
      loadedRef.current = trackKey(t)
      resumePos.current = 0
      commitQueue(rest)
      startLoad(t, rest.index, { why: 'prev' })
    })()
  }, [adoptNativeIndex])

  /**
   * 「按了播放，原生到底响了没有」的回查（见 `resumeGuard` 的说明）。
   *
   * 只在**用户想要它响**的时候挂；900ms 是留给 `resume` 落地 + 一帧 state（250ms）
   * 再加一点余量的时长。到时原生还没报 `playing`，就说明这台播放器救不回来
   * （放完 / 被 stop 过 / 解码器废了），直接走完整加载把它重建一遍 —— 位置不丢。
   */
  const armResumeGuard = (track: LocalTrack, index: number) => {
    window.clearTimeout(resumeGuard.current)
    const at = snapRef.current.position
    let tries = 0
    const check = async () => {
      resumeGuard.current = 0
      /* 用户在这段里又按了暂停：那就该停着，别替他放 */
      if (autoCancel.current) return
      /*
       * **现问一次原生**，别信缓存帧。
       *
       * `player://state` 是 250ms 一帧的广播，但 iOS 从后台回来 / WebView 被挂起过
       * 那段时间里事件流是断的，`lastKnownPlayerState()` 拿到的是**冻结前**的那一帧
       * （playing=false）。照它判就是「其实已经出声了，却被判成死路 → 重新加载」，
       * 用户听到「咔一下、转圈、又从头放」（2026-11-24 反馈）。
       */
      const fresh = (await bridge.playerState().catch(() => null)) as LiveProbe | null
      const cached = lastKnownPlayerState() as LiveProbe | null
      const live = fresh ?? cached
      if (live && live.playing === true) return
      const hasSrc = !!(live?.trackPath || live?.trackUrl || live?.track_path || live?.track_url)
      /*
       * 「还在准备，不是死路」——再给一次机会，别急着推倒重来。
       *
       * 以前只认 `live.want === true`（安卓 PlaybackService 会上报 wantPlay）。
       * 但 **iOS 的 Rust PlayerSnapshot 根本没有 want 字段**：这条保护在 iPhone 上
       * 恒假，于是点播放 900ms 后只要那一帧 `playing=false`（首段缓冲偶尔就是超过
       * 900ms），就判定「resume 死了」→ startLoad 重新加载 → 用户听到
       * 「先播一下、又停、转圈、又从头播」的一整串卡顿（2026-11-25 反馈）。
       *
       * 现在改成两个平台都成立的判据：**原生手里有这首音源**（hasSrc）就说明
       * resume 有落脚点、Cmd::Resume 正在路上——缓冲慢不是死路。真死了
       * （sink 被 Stop 收掉）时 `resume()` 当场返回 false，前端在那条分支里
       * 已经直接重载了，根本走不到这里，所以这里的宽限不会掩盖真故障。
       * 仍然最多再看两次（2.4s），不会无限等。
       */
      if (hasSrc && tries < 2) {
        tries += 1
        resumeGuard.current = window.setTimeout(check, 1200)
        return
      }
      /*
       * **原生正在重建输出流：再给它一点时间。**
       *
       * iOS 拔耳机 / 蓝牙改道 / 被打断之后，resume 会走「重建输出流」那条路：
       * 重配会话 + 重新缓冲在线音频，真机上要好几秒。以前这里 900ms + 两次
       * 1.2s 就判「resume 死了」，把正在重建的播放推倒重来 → 又一次取链
       * → 又一次重建，用户听到的就是「点播放又自动暂停，反反复复」。
       * 重建有原生的 `rebuilding` 真值，最多再多等 4×1.5s。
       */
      const rebuilding = live?.rebuilding === true
      if (rebuilding && tries < 4) {
        tries += 1
        resumeGuard.current = window.setTimeout(check, 1500)
        return
      }
      void bridge.trace(`resumefail idx=${index} at=${at.toFixed(1)} live=${live ? 1 : 0}`
        + ` hasSrc=${hasSrc ? 1 : 0} tries=${tries}`
        + ` play=${live?.playing === true ? 1 : 0} want=${live?.want === true ? 1 : 0}`)
      autoCancel.current = false
      lastPlayedIndex.current = index
      loadedRef.current = trackKey(track)
      setSnapshot(s => ({ ...s, playing: true }))
      startLoad(track, index, { startAt: at, autoplay: true, why: 'resume-dead' })
    }
    resumeGuard.current = window.setTimeout(check, 900)
  }

  const togglePlay = useCallback(() => {
    /*
     * 正在为下一首取链：这一刻点播放没有意义，而且会 `resume()` 把**上一首**放出声，
     * 看起来就像「切歌失败了，还是那首」。等加载结束再说。
     */
    /* 读 ref 而不是闭包里的 `snapshot`：同一个渲染帧里连点两下时，
       两次拿到的 `snapshot` 是同一份，第二下会被算成第一下的重复 */
    /*
     * 这一下是用户的动作：先领一个新代号。
     * 之后无论走「暂停」「续播」还是「重新加载」，原生都拿它当分界线——
     * 代号更旧的加载即使还在路上，也只能准备音源、不许出声（见 epochRef）。
     */
    const ep = bumpEpoch()
    const nowPlaying = snapRef.current.playing
    const t0 = currentTrack(queueState)
    const live = lastKnownPlayerState() as LiveProbe | null
    /*
     * `hasNativeSource` 同时认 camelCase（Tauri）和 snake_case（安卓）。
     * 只认后者的话 iOS 上恒为假——这条分支从来没走到过，
     * 于是每次「暂停 → 播放」都掉进重新加载。
     *
     * 还必须确认原生手里装的是**这首**（见 `nativeHolds`）：只看 `index` 的话，
     * 队列换了 / 列表里点了同一位置上的另一首歌（0 → 0）时，原生还挂着上一首的
     * 音源，这一下 `resume()` 放出来的就是上一首（2026-12-27 华为日志：
     * 界面是 Edge of the Knife，耳机里是风陵渡）。
     */
    const onNative = nativeHolds(t0, live, queueState.index)

    /*
     * 留痕：这一下点下去到底走进了哪条分支。
     *
     * 「暂停后点播放会转圈、还从头放一遍」这类问题只看结果猜不出来——是
     * resume 没落脚（`onNative` 假）、是原生手里没播放器、还是回查把「其实
     * 已经在出声」判成了死路。这一行把当时的判据全带上，下一份 app.log 就能
     * 直接对上（`trace` 和原生日志共用一条时间轴）。
     */
    void bridge.trace(
      `toggle ${nowPlaying ? 'play->pause' : 'pause->play'} idx=${queueState.index}` +
      ` onNative=${onNative ? 1 : 0} load=${loadingRef.current ? 1 : 0}` +
      ` want=${live?.want === true ? 1 : 0} live=${live?.playing === true ? 1 : 0}` +
      ` dur=${(snapshot.duration || 0).toFixed(0)}`,
    )

    /*
     * **①「还没有声音，但已经在往响的路上」——这一下是「停」。**
     *
     * 覆盖两个窗口，用户报的「点了暂停它反而响起来」正是这两处：
     *   · 正在取链（`loadingRef`，`play_url` 还没下发）；
     *   · `play_url` 已下发、prepare 还在跑——原生此刻 `want === true`，
     *     几秒后 `onPrepared` 就会 `start()`。界面上这会儿显示的是「播放」图标
     *     （因为确实还没出声），用户点它当然是想「别放了」。
     *
     * 以前这两个窗口的点击被当成「我要听」：`bridge.resume()` 把 `wantPlay`
     * 又写回 true，或者干脆继续往下取链（`autoplay: true`），于是几秒后自己响。
     * 现在统一翻成取消：`autoCancel` 让这一轮取链落地时不出声，`pause()` 把
     * 原生那边的待播意图撤掉。真想让它在加载完之后播，再点一下就行（走 ②）。
     */
    if (!nowPlaying && (loadingRef.current || (onNative && live?.want === true && live?.playing !== true))) {
      playWant.current = { want: false, until: performance.now() + 800 }
      autoCancel.current = true
      /* 这一下也是「停」：把失败分支排的自动跳歌 / 自动重试一并撤掉，
         否则转圈停了、3 秒后它又自己换一首继续转（见 startLoad 的 canSkip） */
      window.clearTimeout(skipTimer.current)
      skipTimer.current = 0
      failRetry.current = null
      /*
       * **把转圈当场收掉。**
       *
       * 以前这里只发一条 `pause` 就返回，`loadingRef` / `loading` 原样挂着：
       * 按钮继续转，用户看不到任何变化 —— 他说的「加载状态下点播放按钮，点了
       * 什么反应都没有」就是这个（2026-12-11）。这一轮已经作废，转圈没有继续
       * 存在的理由；取链落地时 `autoCancel` 会拦住 autoplay，不会再出声。
       */
      stopLoading()
      pendingIndex.current = null
      snapRef.current = { ...snapRef.current, playing: false }
      setSnapshot(s => (s.playing ? { ...s, playing: false } : s))
      void bridge.pause(ep, 'toggle:cancel-loading')
      return
    }
    /*
     * **② 原生手上就是这首、而且已经停了 → 一个 resume 就够。**
     *
     * 这是「点了没反应」最要命的那个形状：前端记的 `loadedRef` 和原生实际状态
     * 一旦脱钩（会话恢复、服务被回收重建、上一轮加载走了缓存分支），
     * 点播放就会掉进 `startLoad` → 在线曲目要重新取链 → 网络一慢就十几秒没有声音，
     * 而界面上那个键看着完全正常。原生本来就有这首、位置也对，一个 resume 就够了。
     * `lastKnownPlayerState()` 是同步读最近一帧，不引入 await。
     */
    if (!nowPlaying && onNative) {
      playWant.current = { want: true, until: performance.now() + 800 }
      autoCancel.current = false
      snapRef.current = { ...snapRef.current, playing: true }
      setSnapshot(s => ({ ...s, playing: true }))
      loadedRef.current = trackKey(t0!)
      /*
       * 先问原生「这个 resume 能救回来吗」。
       *
       * 答 `true`：照旧，一个 resume 落地，再挂 900ms 的回查兜底。
       * 答 `false`：播放器已经不在了（被 Stop 收掉 / 上一轮加载失败）。
       *   以前这种要等回查超时（900ms + 最多两次 1.2s 的重试）才推倒重来，
       *   而 resume 落空的那一下会先让界面「转一下」，用户听到的就是
       *   「咔一下、转圈、又从头放一遍」（2026-11-24 反馈）。现在当场重载。
       */
      void bridge.resume(ep, 'toggle:resume-native').then(alive => {
        if (alive) {
          armResumeGuard(t0!, queueState.index)
          return
        }
        const at = snapRef.current.position
        void bridge.trace(`resume 落空 idx=${queueState.index} at=${at.toFixed(1)} -> 直接重载`)
        playWant.current = null
        autoCancel.current = false
        lastPlayedIndex.current = queueState.index
        startLoad(t0!, queueState.index, { startAt: at, autoplay: true, why: 'toggle:reload-dead' })
      })
      return
    }
    /*
     * 取链中的点击已经在 ① 里统一处理成「取消」了。
     *
     * 原来这里有一条「加载中点一下 = 我想听」的分支（`loadingThis`），本意是修
     * 「冷启动恢复会话的那几秒里点播放没反应」。代价是：用户点了一首没听过的歌，
     * 还在取链时改主意点一下，前端把这一下当成「我要听」，等链回来 `autoplay: true`
     * ——于是声音在用户已经按过暂停之后自己响起来。现在宁可让他多点一下。
     */
    if (!nowPlaying) {
      // 恢复上次曲目后 Rust 侧尚未加载任何音频：从上次进度接着播，否则是「点了没声」
      const t = currentTrack(queueState)
      /*
       * `duration <= 0` 也得重新加载，不能只信 `loadedRef`。
       *
       * `loadedRef` 是**前端自己**记的「我已经让原生加载过了」，但原生那边的播放器
       * 是可能没了的：服务被系统回收、被 `stopSelf` 收掉、或者上一次加载其实失败了
       * （在线歌取链超时）。那些情况下 `resume()` 落到一个没有 MediaPlayer 的服务里
       * 什么都不会发生，界面上就是「点播放没反应」——华为真机上重启应用后第一次
       * 播放必现（`loadedRef` 记着、`mp` 却是 null）。
       * 有源的时候暂停也会有时长，所以这条判断不会误伤正常暂停。
       */
      if (t && (loadedRef.current !== trackKey(t) || snapshot.duration <= 0)) {
        /*
         * 从哪儿接着放：`resumePos` 优先（冷启动恢复算好的），否则用**界面上
         * 正显示的那个位置**。
         *
         * 不能只认 `resumePos`：它会话恢复完就清零了，而 `snapshot.duration <= 0`
         * 这个分支恰恰是「原生那边的播放器没了」（服务被回收 / 上一轮加载失败）——
         * 此时用户界面上还停在 2:30，点播放却从 0 开始，听起来就是
         * 「这首歌停了，又从头放了一遍」。
         */
        const start = resumePos.current || (snapRef.current.position > 0 ? snapRef.current.position : 0)
        resumePos.current = 0
        /* 用户按了播放 = 要出声：解开暂停锁（按过「停止」之后锁是立着的，
           不解的话这一轮会老老实实取链、然后静音，又是「点了没反应」） */
        resumeIntent()
        loadedRef.current = trackKey(t)
        lastPlayedIndex.current = queueState.index
        setSnapshot(s => ({ ...s, playing: true, position: start || s.position }))
        startLoad(t, queueState.index, { startAt: start, autoplay: true, why: 'toggle:reload' })
        return
      }
    }
    /*
     * 乐观翻转 + 意图锁。
     *
     * 只乐观翻转不够：原生那一帧旧状态会把它顶回来（就是这次的闪烁）。锁 800ms
     * 是「等一帧 state 的余量」——tick 是 250ms，命令生效通常 <100ms；超过这个
     * 时间还没追平，说明 pause/resume 是真没生效，那正好该回滚成原生值。
     * `snapRef` 同步写一份：`commitSnapshot` 是拿它做去重比较的，
     * 不写的话下一帧会被判成「变了」，界面又被推回去一次。
     */
    const want = !nowPlaying
    playWant.current = { want, until: performance.now() + 800 }
    snapRef.current = { ...snapRef.current, playing: want }
    setSnapshot(s => ({ ...s, playing: want }))
    if (want) {
      autoCancel.current = false
      /* 同上：这条 resume 也可能是条静默命令，留一次回查 */
      if (t0) armResumeGuard(t0, queueState.index)
      void bridge.resume(ep, 'toggle:play')
    } else {
      /*
       * 暂停要能「拦住还没回来的那一轮取链」。
       *
       * 此刻原生手里可能根本没有播放器（在线歌还在取链），`pause()` 落到空处；
       * 几秒后链回来了，`startLoad` 如果照旧 `autoplay: true` 下发，声音就会在
       * 用户已经按过暂停之后响起来 —— 这就是「暂停了还是会继续播放音乐」。
       * 置上这个标记，那一轮只建播放器不出声（见 autoCancel）。
       */
      autoCancel.current = true
      /* 暂停 = 别再自动换歌：上一首失败排的 3 秒跳歌倒计时在这里撤掉 */
      window.clearTimeout(skipTimer.current)
      skipTimer.current = 0
      failRetry.current = null
      void bridge.pause(ep, 'toggle:pause')
    }
  }, [snapshot.duration, queueState, bumpEpoch, resumeIntent, stopLoading, nativeHolds])

  /**
   * 明确「我要听」——媒体键 play / 锁屏卡 play 走这里，与 togglePlay 分开。
   *
   * 2026-12-02 app.log：11:21:28 耳机暂停、11:21:32 耳机下一曲（startLoad 在线
   * 取链中、原生还没有 track），11:21:44 用户按耳机播放，Rust 的 smtcmd 判
   * 「no track」直接 return——意图没到前端，从此静音到 11:24。安卓的
   * setPlayingInService 在「没有播放器 / 还没 prepared」时是把意图落账再交给
   * 前端走完整链路，不会吞。Rust 侧改成分发给前端（见 smtc.rs dispatch），
   * 前端用这条**明确播放**接住。
   *
   * 和 togglePlay 的关键区别：**取链中不能被当成「取消」**。
   * togglePlay 的 `!nowPlaying && loadingRef` 分支是触屏点播放键的语义修正
   * （那种场景用户多半是想暂停）；媒体键的 play 是明确的「要出声」，这里只
   * 解开暂停锁，让在飞的那轮加载落地时出声，而不是把它 pause 掉。
   */
  const play = useCallback(() => {
    const ep = bumpEpoch()
    resumeIntent()                       // 清 autoCancel：这一轮要出声
    const t = currentTrack(queueState)
    if (!t) return
    const live = lastKnownPlayerState() as LiveProbe | null
    const onNative = nativeHolds(t, live, queueState.index)

    if (loadingRef.current) {
      /* 取链在飞：不 pause、不重新加载（那会顶掉正在回来的链），解开锁即可 */
      playWant.current = { want: true, until: performance.now() + 1200 }
      setSnapshot(s => (s.playing ? s : { ...s, playing: true }))
      return
    }
    if (onNative && !snapRef.current.playing) {
      /* 原生有这首、只是停着：一个 resume 就够，落空再重载 */
      playWant.current = { want: true, until: performance.now() + 800 }
      setSnapshot(s => ({ ...s, playing: true }))
      void bridge.resume(ep, 'play:native').then(alive => {
        if (alive) { armResumeGuard(t, queueState.index); return }
        void bridge.trace(`play: resume 落空 idx=${queueState.index} -> 重载`)
        lastPlayedIndex.current = queueState.index
        startLoad(t, queueState.index, { autoplay: true, why: 'play:reload-dead' })
      })
      return
    }
    if (snapRef.current.playing) return
    /* 原生没有这首 / 从未加载：从当前曲目重新起（恢复的进度优先） */
    lastPlayedIndex.current = queueState.index
    setSnapshot(s => ({ ...s, playing: true }))
    startLoad(t, queueState.index, {
      startAt: resumePos.current || undefined,
      autoplay: true,
      why: 'play:reload',
    })
  }, [queueState, bumpEpoch, resumeIntent, startLoad, armResumeGuard, nativeHolds])

  /**
   * `alreadyApplied`：原生**已经**跳过这一次了，这里只把界面跟上（见下面
   * `media://seek` 那条监听）。不传就照常下发 `bridge.seek`。
   */
  const seek = useCallback((secs: number, opts?: { alreadyApplied?: boolean }) => {
    setSnapshot(s => ({ ...s, position: secs, }))
    // 还没加载音频（刚启动恢复出来的状态）：把位置记下来，点播放时从这里开始
    const t = currentTrack(queueState)
    if (t && loadedRef.current !== trackKey(t)) resumePos.current = secs
    // 本地文件 seek 是内存级操作，1.5s 足够；在线要重开 Range 请求，给 4s
    seekGuard.current = { target: secs, until: performance.now() + (curOnlineRef.current ? 4000 : 1500) }
    if (!opts?.alreadyApplied) void bridge.seek(secs)
  }, [queueState])

  /*
   * 锁屏 / 控制中心拖进度条 → 原生那边已经直接 seek 了播放器，这里把 UI 跟上。
   *
   * 为什么不等 2s 看门狗对账：从锁屏切回 App，看到进度条先弹回原处、两秒后才
   * 跳过去，观感就是「拖动没生效」。事件里带的是原生夹取过的最终位置。
   */
  useEffect(() => {
    if (!isIOS) return
    let un: (() => void) | undefined
    let live = true
    void (async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event')
        const off = await listen<{ position?: number }>('media://seek', e => {
          const p = e.payload?.position
          /*
           * **只跟界面，不再下发一次 seek。**
           *
           * 原生收到锁屏那条 `changePlaybackPosition` 时已经 `p.seek()` 过了，
           * 这里再 `bridge.seek` 就是同一首曲子上连着两次 seek（日志里能看见
           * 两条 `seek 2.28s ok=true` 相差 1ms）。第二次不仅白等，还要在
           * rodio 的阻塞 seek 上再排一轮——正好撞上 2026-11-29 那次「拖完进度条
           * 歌再也放不起来」的卡死。
           */
          if (typeof p === 'number' && Number.isFinite(p) && p >= 0) seek(p, { alreadyApplied: true })
        })
        if (live) un = off
        else off()
      } catch { /* 浏览器预览 */ }
    })()
    return () => { live = false; un?.() }
  }, [seek])

  const setVolume = useCallback((v: number) => {
    const vol = Math.min(1, Math.max(0, v))
    setSnapshot(s => ({ ...s, volume: vol }))
    void bridge.setVolume(vol)
    if (vol > 0) {
      /*
       * 只有「听得到的音量」才存档。
       * 静音时把 0 写进 KEYS.volume 的话，下次启动就是静音启动，
       * 用户完全无法把「没声音」和「上次点过静音」联系起来——那是 bug 的形状。
       */
      lastVolRef.current = vol
      mutedRef.current = false
      setMuted(false)
      void settings.set(KEYS.volume, vol)
    } else {
      /*
       * 拖到最左 = 静音，开关也要跟上。不然那颗按钮还以为自己在「有声音」档，
       * 点下去先执行一次「静音」（本来就是 0，等于没反应），得点第二次才恢复——
       * 用户看到的就是「点了没效果」。
       */
      mutedRef.current = true
      setMuted(true)
    }
  }, [])

  /* 真实静音：Rust / MediaPlayer 的音量真的变 0，不是只把图标换掉 */
  const toggleMute = useCallback(() => {
    /* 判「此刻有没有声音」而不是只看开关：滑杆拖到 0 时 muted 也是真 */
    const silent = mutedRef.current || snapRef.current.volume <= 0.001
    if (silent) {
      const back = lastVolRef.current > 0.001 ? lastVolRef.current : 0.6
      mutedRef.current = false
      setMuted(false)
      setSnapshot(s => ({ ...s, volume: back }))
      void bridge.setVolume(back)
      void settings.set(KEYS.volume, back)
    } else {
      const cur = snapRef.current.volume
      if (cur > 0.001) lastVolRef.current = cur
      mutedRef.current = true
      setMuted(true)
      setSnapshot(s => ({ ...s, volume: 0 }))
      void bridge.setVolume(0)
    }
  }, [])

  const nudgeVolume = useCallback((d: number) => {
    /* 静音态下以「静音前的音量」为基准，否则从 0 一格一格爬，听着像没反应 */
    const base = mutedRef.current ? lastVolRef.current : snapRef.current.volume
    setVolume(Math.min(1, Math.max(0, base + d)))
  }, [setVolume])

  const cycleMode = useCallback(() => {
    setQueueState(q => {
      const st = cycleRepeat(q)
      const { event: _e, ...rest } = st
      return rest
    })
  }, [])

  const addToQueue = useCallback((track: LocalTrack, position: 'end' | 'next') => {
    setQueueState(q => enqueue(q, track, position))
  }, [])

  const addManyToQueue = useCallback((tracks: LocalTrack[], position: 'end' | 'next') => {
    if (!tracks.length) return
    setQueueState(q => {
      // 「下一首播放」多选逐个插到当前曲后面会反序：倒着插才是列表顺序
      const list = position === 'next' ? [...tracks].reverse() : tracks
      return list.reduce((acc, t) => enqueue(acc, t, position), q)
    })
  }, [])

  const reorder = useCallback((from: number, to: number) => {
    setQueueState(q => reorderQueue(q, from, to))
  }, [])

  const remove = useCallback((id: string) => {
    setQueueState(q => {
      const next = removeFromQueue(q, id)
      /*
       * 队列被清空：无条件收摊。
       *
       * 以前这一步套在「删的正好是当前曲目」那个判断里，删最后几首时索引
       * 可能已经不是它了，于是 bridge.stop() 一次都没发出去——原生的服务、
       * 前台通知、媒体会话全留在那儿，MIUI 照样画那块空白的媒体卡。
       */
      if (next.queue.length === 0) {
        void bridge.stop()
        lastPlayedIndex.current = -1
        return next
      }
      if (q.index >= 0 && q.queue[q.index]?.id === id) {
        if (next.index !== q.index) {
          lastPlayedIndex.current = next.index
          startLoad(next.queue[next.index], next.index, { why: 'remove' })
        } else {
          lastPlayedIndex.current = -1
        }
      }
      return next
    })
  }, [])

  const removeTracks = useCallback(async (ids: string[]) => {
    if (!ids.length) return
    const set = new Set(ids)
    // 单首失败不影响其它：用户点的是"批量移除"，不该被一个坏记录卡住
    await Promise.all(ids.map(id => bridge.removeTrack(id).catch(() => {})))
    setLibrary(prev => prev.filter(t => !set.has(t.id)))
    setQueueState(q => {
      const beforeId = q.queue[q.index]?.id ?? null
      let next = q
      for (const id of set) next = removeFromQueue(next, id)

      if (!next.queue.length) {
        void bridge.stop()
        loadedRef.current = null
        lastPlayedIndex.current = -1
        return next
      }

      const afterId = next.queue[next.index]?.id ?? null
      if (afterId !== beforeId) {
        // 当前曲被删了（或被顺延到下一首）：让 index 与已播记录对齐，
        // 否则下面的 [queueState] effect 会把它当成"换歌"自动开播
        lastPlayedIndex.current = next.index
        if (beforeId && set.has(beforeId)) {
          const t = next.queue[next.index]
          loadedRef.current = null
          if (snapRef.current.playing) {
            loadedRef.current = trackKey(t)
            startLoad(t, next.index, { why: 'removeBatch' })
          } else {
            setSnapshot(s => ({ ...s, position: 0, duration: t.duration }))
          }
        }
      }
      return next
    })
  }, [])

  const clear = useCallback(() => {
    loadedRef.current = null
    resumePos.current = 0
    void bridge.stop()
    lastPlayedIndex.current = -1
    setQueueState(q => clearQueue(q))
    setSnapshot(s => ({ ...s, playing: false, position: 0, duration: 0 }))
  }, [])

  /** 重载当前在线曲目：keepProgress 时从当前位置续上（换音质用） */
  const reloadOnline = useCallback((keepProgress: boolean, opts?: { bypassCache?: boolean; fallbackQuality?: string; keepSound?: boolean }) => {
    const t = currentTrack(queueState)
    if (!t || !isOnlineTrack(t)) return
    /*
     * 续播位置给成**函数**：换音质那轮（keepSound）取链期间旧档位一直在响，
     * 位置要到下发那一刻才取（见 startLoad 的 startAtNow）——否则换过去
     * 会往回跳取链耗掉的那几秒。
     */
    startLoad(t, queueState.index, {
      startAt: keepProgress ? () => snapRef.current.position : 0,
      autoplay: true,
      ...opts,
    })
  }, [queueState, startLoad])

  /**
   * 换源：把当前音源拉黑后重取。
   * 这是常驻能力而不是异常分支——第三方音源随时会挂，用户需要一键绕过。
   */
  const switchSource = useCallback(() => {
    const t = currentTrack(queueState)
    if (!t || !isOnlineTrack(t)) return
    const now = lastSourceId.current
    if (now) {
      const key = trackKey(t)
      if (excluded.current.key !== key) excluded.current = { key, ids: [] }
      if (!excluded.current.ids.includes(now)) excluded.current.ids.push(now)
    }
    /*
     * **必须绕过缓存**，否则「换源」是个假按钮。
     *
     * 缓存按曲目 id 永久定居，命中时整条取链路径都不走；用户点了换源，
     * 播的还是磁盘上那一份（`cache hit` 一行都不出网）。「原版放出来是纯音乐、
     * 换源也没用」就是这么来的（2026-12-03 鼓楼：K×H测试 给的
     * `host=car-er.kuwo.cn` 是伴奏，缓存一存，换多少次源都在听同一份）。
     *
     * 绕过之后成功后走 `bypassCache` 分支：先 drop 旧缓存再落新的，
     * 下一轮缓存才是新音源那份。`keepSound` 让旧的在响着的时候取新链，不中断。
     */
    reloadOnline(false, { bypassCache: true, keepSound: true })
  }, [queueState, reloadOnline])

  /** 换音质：保持进度，不清空已排除的音源（那是另一个维度的问题） */
  /**
   * 原地重试当前曲目：**不**把上次的音源拉黑。
   *
   * 和 `switchSource` 的区别就是这一条：取链超时（尤其断网重连后的头几秒）不是
   * 音源的问题，把人家拉黑等于自己把可用音源一个个删掉。所以这条只重新取一次。
   */
  const retryCurrent = useCallback(() => {
    failRetry.current = null
    retryTries.current = { key: '', n: 0 }
    setLastError(null)
    setTrackError(null)
    reloadOnline(false)
  }, [reloadOnline])

  /**
   * 换音质：保持进度重取。
   *
   * **必须绕过本地缓存**（`bypassCache`）：缓存里的那份是旧档位出链落盘的，
   * 命中缓存的话这一轮直接把同一份文件又播了一遍——用户看到的就是
   * 「切了音质没反应，选中态也没变」（2026-11-20）。绕过缓存重新取链，
   * 成功后才把旧档位的缓存换成新的（见 success 分支）；离线取不到链时
   * 旧缓存还在，不影响播放。
   */
  const changeQuality = useCallback((q: string) => {
    const t = currentTrack(queueState)
    /* 点的就是正在播的这一档：什么都不做。三处入口（胶囊菜单 / 更多面板 / 设置页）
       都不过滤当前档，误点当前档以前会触发一整轮「暂停 → 重新取链 → 续播」——
       用户看到的就是「每点一下音乐断一下，好像不能正常播了」（2026-11-21）。
       真想强制重取有「换源 / 重试」入口，不走这里。 */
    if (!t || !isOnlineTrack(t) || onlineQualityRef.current === q) return
    const prev = onlineQualityRef.current
    /*
     * **反馈要立刻出现**：以前要先落盘偏好再 reloadOnline，手机上存储写入
     * 慢半拍，这几百毫秒里界面纹丝不动，用户不知道有没有点中
     * （2026-11-21「没有立马出现加载动画」）。
     * 这里同步先把「取链中」点亮——startLoad 随后会原样再设一遍，失败路径也会收掉。
     */
    setOnlineBusy(true)
    setOnlineQuality(null)
    setOnlineNotice(null)
    /* 换音质是「对**这首歌**要一个档位」：先清掉跨平台兜底记录，回到最初找到
     * 它的音源去取。兜底平台往往只有标准档，不清的话高音质永远回不来——
     * 下一次取链还会从兜底平台出发（2026-11-21）。 */
    forgetSubstitute(t.id)
    /* 切音质 = 明确要听：解开暂停锁，取到链就从原位置接着放。
       用户暂停中切音质以前不会自动播（autoCancel 锁着），被当成「切换了不播放」（2026-11-21）。 */
    resumeIntent()
    /* 带上原档位：新档位取不到链时回退原音质继续播（见 startLoad 的失败分支）。
       keepSound：取链期间旧档位继续响，新档位好了无缝换——「切音质等好几秒
       没声音」的体感主要就来自那段静音（2026-11-21）。 */
    /* 手选的档位只记在**这一首**上：全局偏好由设置页管，见 qualityPickRef 的注释 */
    qualityPickRef.current.set(t.id, q)
    /*
     * 回退落点：这一步现在**必须**有值。
     *
     * `prev`（当前曲目显示的档位）在切换开始时就被置 null 了，实测常常是空的；
     * 那样 `fallbackQuality` 传下去是 undefined，失败分支就一路走到「跳过整首」。
     * 用「最近一次真的播起来的档位」补上，最差也落到标准档——
     * 用户要的是「这首歌别停」，不是「切不了就跳走」。
     */
    const fallback = prev ?? lastGoodQualityRef.current ?? '128k'
    void reloadOnline(true, { bypassCache: true, fallbackQuality: fallback, keepSound: true })
  }, [queueState, reloadOnline, resumeIntent])

  const refreshLibrary = useCallback(async () => {
    const tracks = cleanLibrary(await bridge.getTracks())
    setLibrary(tracks)
    setLibraryVersion(v => v + 1)
  }, [])

  const scan = useCallback(async (scope: ScanScope, dirs: string[] = []) => {
    setScanning(true)
    setScanProgress({ found: 0, parsed: 0 })
    try {
      const res = await bridge.scanMusic(scope, dirs, false)
      await refreshLibrary()
      const now = Date.now()
      setLastScanAt(now)
      setScanScope(scope)
      setLastRoots(res.roots ?? [])
      setLastSkipped(res.skipped ?? 0)
      setLastTruncated(Boolean(res.truncated))
      void settings.set(KEYS.lastScanAt, now)
      void settings.set(KEYS.scanScope, scope)
      void settings.set(KEYS.scanRoots, res.roots ?? [])
      void settings.set(KEYS.scanVersion, SCAN_VERSION)
      if (scope === 'custom' && dirs.length) {
        void settings.set(KEYS.scanDirs, dirs)
      }
    } catch (e) {
      console.error('扫描失败', e)
    } finally {
      setScanning(false)
      setScanProgress(null)
    }
  }, [refreshLibrary])

  const rescan = useCallback(async () => {
    const scope = scanScope === 'custom' ? 'custom' : scanScope
    const dirs = scope === 'custom' ? (await settings.get<string[]>(KEYS.scanDirs)) ?? [] : []
    await scan(scope as ScanScope, dirs)
  }, [scan, scanScope])

  const removeTrack = useCallback(async (id: string) => {
    await bridge.removeTrack(id)
    setLibrary(prev => prev.filter(t => t.id !== id))
    setQueueState(q => removeFromQueue(q, id))
  }, [])

  /* ---------------- 定时关闭 / 音量保护（安卓原生执行，前端只发命令） ---------------- */

  const setSleep = useCallback((min: number | 'track' | null) => {
    /*
     * 安卓：Kotlin `SleepTimer`；iOS / 桌面：Rust `sleep` 模块 + `sleep_set`。
     * 其余环境（纯浏览器预览）没有原生命令，直接返回。
     */
    if (!isAndroid && !isIOS) return
    /*
     * 乐观更新：先按用户选的值画上，等原生下一帧把真值带回来（`sleep` 字段）。
     * 不乐观的话，点了「30 分钟」面板要等 250ms 才变成「30 分钟」，
     * 用户会以为没点上、再点一次。
     */
    if (min === null) setSleepState({ on: false, track: false, remain: 0 })
    else if (min === 'track') setSleepState({ on: true, track: true, remain: 0 })
    else setSleepState({ on: true, track: false, remain: Math.max(0, Math.round(min * 60)) })
    void bridge.invoke('sleep_set', min === null ? { minutes: 0 } : min === 'track' ? { track: true } : { minutes: min })
      .catch(() => { /* 老版本没有这条命令：下一个 tick 会把状态改回去 */ })
  }, [])

  const setAudioGuard = useCallback((on: boolean) => {
    setAudioGuardState(on)
    void settings.set(KEYS.audioGuard, on)
    if (isAndroid) {
      void bridge.invoke<boolean>('audio_guard', { on }).catch(() => { /* 同上 */ })
    }
  }, [])

  /* 挂载时把音量保护的真值推给原生：原生自己也存了一份（见 Bridge.init），
     这里再推一次是为了「设置文件比 prefs 新」的所有情况（换机恢复、手改文件） */
  useEffect(() => {
    if (!isAndroid) return
    void settings.get<boolean>(KEYS.audioGuard).then(v => {
      if (v === null || v === undefined) return
      setAudioGuardState(!!v)
      void bridge.invoke('audio_guard', { on: !!v }).catch(() => {})
    })
  }, [])

  const value = useMemo<PlayerCtx>(() => ({
    queueState, current: currentTrack(queueState), snapshot, scanning, scanProgress,
    online: isOnlineTrack(currentTrack(queueState)),
    loading,
    onlineBusy,
    onlineSource,
    onlineQuality,
    /* 真实可选的档位：平台说「这首有」∩ 音源说「我能取」（见 usableQualities） */
    onlineQualities: usableQualities(currentTrack(queueState)),
    onlineVia, onlineActual, onlineNotice,
    clearNotice: () => setOnlineNotice(null),
    switchSource,
    retryCurrent,
    changeQuality,
    library, libraryVersion, lastScanAt, lastRoots, lastSkipped, lastTruncated, scanScope,
    ready,
    playList, playOne, next, prev, togglePlay, play, seek, setVolume, cycleMode,
    muted, toggleMute, nudgeVolume,
    setScrubbing: (b: boolean) => { scrubRef.current = b },
    addToQueue, addManyToQueue, reorder, remove, removeTracks, clear, refreshLibrary, scan, rescan, removeTrack,
    lastError, clearError, stopPlayback, lyrics, lyricsLoading, reloadLyrics,
    trackError,
    sleep, setSleep, audioGuard, setAudioGuard,
  }), [queueState, snapshot, scanning, scanProgress, library, libraryVersion, lastScanAt, lastRoots,
    lastSkipped, lastTruncated, scanScope, ready, loading,
    onlineBusy, onlineSource, onlineQuality, onlineVia, onlineActual, onlineNotice,
    switchSource, changeQuality, retryCurrent,
    playList, playOne, next, prev, togglePlay, play, seek, setVolume, cycleMode,
    muted, toggleMute, nudgeVolume,
    addToQueue, addManyToQueue, reorder, remove,
    removeTracks, clear,
    refreshLibrary, scan, rescan, removeTrack, lastError, trackError, clearError, stopPlayback, lyrics, lyricsLoading, reloadLyrics,
    sleep, setSleep, audioGuard, setAudioGuard])

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}
