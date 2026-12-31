/**
 * 在线音频的本地缓存。
 *
 * 解决的是这一句：「每次打开都要重新请求吗」。
 *
 * 在线曲目的直链是**一次性**的——签名十几分钟就过期，而且每次都要走一遍
 * 「音源脚本 → 平台接口 → 拼直链 → 探活」，慢的时候要两三秒才出声。
 * 于是这里在后台把整首歌落到本地：下次再听同一首，直接把它当本地文件播，
 * 秒开，也不需要网络。
 *
 * 三条约束：
 *   1. **不阻塞播放**：补缓存是 `void` 的后台任务，失败无所谓（下次再补）；
 *   2. **不占用户下载目录**：缓存放 `AppCache/cache/audio`，设置页有「清空缓存」，
 *      清缓存只删这个目录，用户主动下载到「下载」文件夹的歌一份都不动；
 *   3. **索引要落盘**：文件名是「曲目 id + 扩展名」，但找回来的时候得先知道扩展名，
 *      所以单独存一张 `id → { ext, at, size }` 的索引表。
 */
import { bridge, isDesktop } from './bridge'
import { waitIdle } from './idle'
import { clearMediaIndex, mediaIndexPaths } from './mediaCache'
import { settings } from './settings'
import { titleMismatch, unexpectedDanceMix, versionMismatch } from './titleMatch'
import type { SearchSong } from '@shuyin/lx-provider'

interface CacheEntry {
  /** 文件扩展名（含点），如 `.mp3` */
  ext: string
  /** 落盘时间戳 */
  at: number
  /** 字节数，0 表示还没写完 */
  size: number
  /**
   * 这份缓存出链时的音质档位（320k / flac …）。
   *
   * 缓存按「曲目 id」只存一份——音质切过之后，这份文件是哪个档位只有这里知道。
   * 播放缓存命中时 UI 用它显示选中态；没有这个字段的旧缓存按 null 处理。
   */
  q?: string
  /**
   * 落盘的绝对路径。
   *
   * 淘汰之后要按路径核对「文件还在不在」来清索引，光有 ext 拼不出来
   * （文件名规则在原生侧，`safe_key` 的替换规则前端不该复制一份）。
   * 早期版本的索引没有这个字段，sweep 时会补。
   */
  path?: string
  /**
   * 这份缓存是**谁给的**（`平台/音源脚本`，例如 `酷狗/K×H测试`）。
   *
   * 「原版放出来是纯音乐」这类问题最麻烦的地方就在这：缓存按 id 永久定居，
   * 一次烂源会被固化下来，而且命中缓存时根本不出网，日志里只剩一行
   * `cache hit`——事后完全无法回答「这是官方平台给的，还是某个聚合脚本给的」。
   * 记下来，命中时打出来，下一份日志就能直接判。
   */
  src?: string
  /** 仅存换源后查歌词所需的公开元数据，避免持久化平台原始响应和直链。 */
  lyricSong?: Omit<SearchSong, 'raw'>
}

const INDEX_KEY = 'cache.audioIndex'

/** id → 索引（权威数据在内存，写盘节流） */
const index = new Map<string, CacheEntry>()
/** 正在补缓存的 id：避免同一首歌并发下两遍 */
const warming = new Set<string>()
let booted: Promise<void> | null = null
let saveTimer = 0

function boot(): Promise<void> {
  if (!booted) {
    booted = settings.get<Record<string, CacheEntry>>(INDEX_KEY).then(v => {
      if (!v || typeof v !== 'object') return
      for (const [k, e] of Object.entries(v)) {
        if (e && e.ext) index.set(k, e)
      }
    }).catch(() => { /* 读不到就当空 */ })
  }
  return booted
}

function persist() {
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => {
    const obj: Record<string, CacheEntry> = {}
    for (const [k, v] of index) obj[k] = v
    void settings.set(INDEX_KEY, obj).catch(() => {})
  }, 800)
}

/** 从直链猜扩展名（和下载用的是同一套规则，猜不到按 mp3） */
function extOf(url: string): string {
  const m = /\.(mp3|m4a|aac|flac|wav|ogg)(?:[?#]|$)/i.exec(url)
  return m ? `.${m[1].toLowerCase()}` : '.mp3'
}

/**
 * 命中缓存返回可直接播放的本地路径，否则 null（索引会顺手清掉已失效的条目）。
 *
 * `expectSec` 是「这首歌本来该多长」，用来验一验缓存里那份到底是不是它。
 *
 * 为什么非要验：缓存是按「曲目 id + 扩展名」存的，一旦某次出网拿到的是**另一首歌**
 * （音源给错、平台串了），那首歌从此就跟着 id 定居在硬盘上了。之后每次点这首歌
 * 都命中缓存，压根不出网，`verify` 一次都不会跑——用户听到的就是「标题写着花海，
 * 声音是邓紫棋唯一」，而且怎么重开都还是它。只有把文件本身读一遍才能发现。
 */
export async function cachedAudio(trackId: string, expectSec = 0, expectTitle = '', expectArtist = ''): Promise<string | null> {
  await boot()
  const e = index.get(trackId)
  if (!e) return null
  const p = await bridge.cacheLookup(trackId, e.ext).catch(() => null)
  if (!p) {
    // 文件被用户手动删了 / 清了缓存：索引跟着失效，别再反复查
    index.delete(trackId)
    persist()
    return null
  }
  /** 判死刑：索引和文件一起清掉，让上层重新取链 */
  const dropWrong = async (): Promise<null> => {
    index.delete(trackId)
    persist()
    void bridge.cacheDrop(trackId, e.ext).catch(() => false)
    return null
  }
  // 短于 45 秒的不判（搜索结果时长误差占比太大，见 online.ts 里的同一套阈值）
  if (expectSec >= 45) {
    const real = await bridge.localAudioDuration(p).catch(() => 0)
    if (real > 0 && Math.abs(real - expectSec) > Math.max(10, expectSec * 0.06)) {
      // 缓存里是别人的歌
      return dropWrong()
    }
  }
  /*
   * 名字这一道必须有，而且**不能只在时长上判**。
   *
   * 实测：播《孤勇者》（256 秒）拿到的文件是邓紫棋《唯一》（253.7 秒），
   * 差 2.3 秒，6% 容差里全绿；可文件标签明明白白写着 TITLE=唯一。
   * 缓存又是「按 id 永久定居」的，这份错文件之后永远跟着这首歌，
   * 用户点了多少次都是错的，而且因为命中缓存根本不会再出网。
   */
  if (expectTitle) {
    const t = await bridge.localAudioTags(p).catch(() => ({ title: '', artist: '' }))
    /* 版本也要判：缓存里那一份可能是 DJ 版 / 伴奏，名字明明「包含」原版歌名 */
    if (titleMismatch(t.title, expectTitle) || versionMismatch(t.title, expectTitle) ||
        unexpectedDanceMix(t.title, t.artist, expectTitle, expectArtist)) return dropWrong()
  }
  return p
}

/**
 * 后台补缓存。
 *
 * `delay` 是故意的，而且比看上去重要：刚点播放的头几秒正在抢带宽
 * （要立刻出声，Rust 侧那 4 个分段线程全在跑），这时候再起一个 4 线程下载
 * 会和流式播放抢同一批连接——用户感知到的就是「怎么点了半天才响」。
 * 6 秒后声音已经稳定、首段也缓够了，再补下载才不影响体感。
 */
/**
 * 后台补一份缓存。返回实际写入的字节数（0 = 没写/已有/失败）。
 *
 * 返回 Promise 是为了让「暂停时批量预取」能**串行**执行：一条一条下，
 * 恢复播放时才不会有一堆下载跟当前这首抢带宽。播放中的单首补缓存照旧
 * 不用 await（`void warmCache(...)`）。
 */
export function warmCache(trackId: string, url: string, delay = 6000, quality?: string, src?: string, song?: SearchSong): Promise<number> {
  if (!bridge.isNative || !url) return Promise.resolve(0)
  if (index.has(trackId) || warming.has(trackId)) return Promise.resolve(0)
  warming.add(trackId)
  const ext = extOf(url)
  return new Promise<number>(resolve => {
    window.setTimeout(() => {
      void (async () => {
        let wrote = 0
        try {
          /*
           * **用户还在摸屏幕就先别下。**
           *
           * 整曲下载是一次阻塞式的原生任务（`download-track`），中途不可取消：
           * 一旦在用户滑列表 / 切歌的时候起来，就得一直等到它下完，
           * 那几十毫秒一次的主线程抖动就是这么来的。用户 2026-11-15 的原话：
           * 「预加载在用户交互的时候要暂停，否则容易出现卡顿」。
           *
           * `waitIdle` 会一直等到手停下来（含硬上限，别让它永远不跑）。
           */
          await waitIdle(700)
          const slot = await bridge.cacheSlot(trackId, ext)
          if (!slot) return
          const n = await bridge.downloadTrack(url, slot)
          if (n > 0) {
            const entry: CacheEntry = { ext, at: Date.now(), size: n, q: quality, path: slot, src }
            if (song && trackId !== 'online:' + song.source + ':' + song.id) {
              const { source, id, songmid, name, singer, interval, albumName } = song
              entry.lyricSong = { source, id, songmid, name, singer, interval, albumName }
            }
            index.set(trackId, entry)
            persist()
            wrote = n
            /* 刚写就顺手看一眼配额：免得攒到下一次启动才削 */
            void enforceCacheQuota()
          }
        } catch { /* 缓存失败不影响播放，下次再补 */ } finally {
          warming.delete(trackId)
          resolve(wrote)
        }
      })()
    }, delay)
  })
}

/** 缓存占用（字节）。索引只记已知条目，真值问 Rust 目录 */
export const audioCacheSize = () => bridge.cacheSize().catch(() => 0)

/**
 * 这首歌有没有现成的缓存（只查索引，不碰磁盘）。
 *
 * 预缓存要用：已经在本机的那几首别再走一遍「音源脚本 → 平台接口 → 探活」，
 * 那几次请求既慢又快被限流。真正播的时候 `cachedAudio` 还会再验一次文件。
 */
export async function hasCachedAudio(trackId: string): Promise<boolean> {
  await boot()
  return index.has(trackId)
}

/**
 * 缓存里这份音频的音质档位（没有缓存 / 旧索引没记过 → null）。
 *
 * 播放缓存命中时不走取链，`onlineQuality` 以前一直没人设置——音质下拉
 * 「没有对应选中」（用户 2026-11-20）就是它。现在命中路径拿这个值补上。
 */
export async function cachedAudioQuality(trackId: string): Promise<string | null> {
  await boot()
  return index.get(trackId)?.q ?? null
}

/**
 * 索引里记的「这份文件是谁给的」（同步，给日志用）。
 *
 * 早期写完的缓存没有这个字段，返回空串——不知道比编一个强。
 */
export function cachedAudioSource(trackId: string): string {
  return index.get(trackId)?.src ?? ''
}

export function cachedLyricSong(trackId: string): SearchSong | undefined {
  const song = index.get(trackId)?.lyricSong
  return song?.id && song.source && Array.isArray(song.singer) ? { ...song, raw: {} } : undefined
}

/**
 * 丢掉这一首的缓存（索引 + 文件）。
 *
 * 只在「确认要用新档位重新取链」之后调：音质切换成功落链时，旧的低档位文件
 * 换成新的（同一首歌只存一份）。**不要**在切换前就丢——离线时新档位取不到链，
 * 旧的缓存还是唯一的可播资源。
 */
export async function dropCachedAudio(trackId: string): Promise<void> {
  await boot()
  const e = index.get(trackId)
  if (!e) return
  index.delete(trackId)
  persist()
  void bridge.cacheDrop(trackId, e.ext).catch(() => false)
}

/** 清空缓存：删目录 + 清索引，返回释放的字节数 */
export async function clearAudioCache(): Promise<number> {
  index.clear()
  warming.clear()
  persist()
  /* 封面/歌词和音频在同一个目录里一起被删了，索引不能留着指向空气 */
  clearMediaIndex()
  return bridge.cacheClear().catch(() => 0)
}

/* ------------------------------------------------------------------ */
/* 配额与淘汰                                                          */
/* ------------------------------------------------------------------ */

/**
 * 缓存总量上限：桌面 5G、手机 2G（用户 2026-12-03 拍板）。
 *
 * 为什么必须有上限：整曲缓存以前**没有任何上限**——听过的每一首都在后台
 * 落了整份文件，攒一年就是几十 G，用户唯一的出路是去设置里手动清。
 * 缓存本来是「下次秒开」的加速手段，不该长成需要用户管理的资产。
 *
 * 为什么还要看磁盘：配额是固定的，但磁盘真快满时不能再按固定数往死里塞，
 * 最多占可用空间的一半。
 */
const QUOTA_DESKTOP = 5 * 1024 ** 3
const QUOTA_MOBILE = 2 * 1024 ** 3
/** 兜底下限：磁盘只剩几十兆时也别把配额压到 0，否则刚写完就被删，等于没缓存 */
const QUOTA_FLOOR = 100 * 1024 ** 2

/**
 * 这台机器的缓存配额（字节），设置页展示用。
 *
 * 用户得看得见边界：不然缓存涨到 3G 会觉得程序失控，
 * 或者反过来以为「不清就永远没事」。
 */
export const cacheQuotaBytes = isDesktop ? QUOTA_DESKTOP : QUOTA_MOBILE

let lastPruneAt = 0
/** 最近一次「网络真的不通 / 取链失败」的时刻 */
let netWeakAt = 0

/**
 * 记一次网络类失败（取链失败、播放中反复断流）。
 *
 * **离线/弱网期间绝不淘汰缓存**（用户 2026-12-03 明确要求）：那时候缓存
 * 不是加速手段，而是唯一的歌源——删掉就是把人正在听、且没别处可取的歌删了。
 * 判定故意保守：宁可少删一次，也不要在信号差的地方误删。
 */
export function noteNetworkWeak(): void {
  netWeakAt = Date.now()
}

/* 系统级断网（拔网线 / 关 Wi-Fi / 飞行模式）：立刻记一笔，不用等播放失败 */
if (typeof window !== 'undefined') {
  window.addEventListener('offline', () => { netWeakAt = Date.now() })
}

/** 现在像不像「有网且不太差」 */
function networkLooksFine(): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false
  /* 10 分钟内出过网络类失败：当作还在弱网，先不动 */
  return Date.now() - netWeakAt >= 10 * 60_000
}

/** 这一台机器的缓存配额（字节） */
function quotaBytes(free: number): number {
  const base = isDesktop ? QUOTA_DESKTOP : QUOTA_MOBILE
  if (free <= 0) return base
  return Math.max(QUOTA_FLOOR, Math.min(base, Math.floor(free * 0.5)))
}

const mb = (n: number) => (n / 1048576).toFixed(1) + 'M'

/**
 * 把索引里指向已删文件的条目清掉。
 *
 * 为什么必须做：文件没了、`settings.json` 里的记录还在的话，这张表会一直
 * 膨胀（封面索引的 key 是整条 CDN URL，几千张就是几百 KB），而且每次启动
 * 都要全量读一遍解析一遍。一次 IPC 批量 stat 就能收干净。
 */
async function sweepIndexes(): Promise<number> {
  await boot()
  let changed = false

  /* 老索引没记路径（这一版之前写的）：补上，一次补一批，下次 sweep 继续 */
  let filled = 0
  for (const [k, e] of index) {
    if (e.path) continue
    if (filled++ >= 300) break
    const p = await bridge.cacheSlot(k, e.ext).catch(() => '')
    if (p) {
      index.set(k, { ...e, path: p })
      changed = true
    }
  }

  const audio: Array<[string, string]> = []
  for (const [k, e] of index) if (e.path) audio.push([k, e.path])
  const media = mediaIndexPaths()
  const all = [...audio.map(x => x[1]), ...media.map(x => x.path)]
  if (!all.length) {
    if (changed) persist()
    return 0
  }

  const alive = await bridge.cacheStat(all)
  if (alive.length !== all.length) {
    if (changed) persist()
    return 0
  }
  let dead = 0
  audio.forEach(([k], i) => {
    if (!alive[i]) {
      index.delete(k)
      dead += 1
      changed = true
    }
  })
  media.forEach((m, i) => {
    if (!alive[audio.length + i]) {
      m.drop()
      dead += 1
      changed = true
    }
  })
  if (changed) persist()
  return dead
}

/**
 * 启动后跑一次「索引 ↔ 文件」对账。
 *
 * `enforceCacheQuota` 里也会 sweep，但它前面有一堆早退条件（离线、用量没超
 * 配额 1.1 倍），日常几乎走不到 —— 于是 `cache_prune` 删掉的 `cv_*.jpg`、
 * `lrc_*.lrc` 在索引里一直留着指向空气，每次启动 Cover 都白渲染一次失败，
 * 再靠 onError 自愈（2026-12-03 iPhone：一次启动 42 条封面失败）。
 *
 * 主动对账一次，比事后补救便宜：一次批量 stat，删掉的条目直接消失。
 */
export async function repairMediaIndex(): Promise<void> {
  if (!bridge.isNative) return
  const dead = await sweepIndexes()
  if (dead > 0) void bridge.trace(`cache 索引对账 ${dead} 条（文件已不在）`)
}

/**
 * 检查并执行淘汰。**只在有网时删**，且 10 分钟内最多跑一次（`force` 除外）。
 * 返回释放的字节数。
 *
 * 调用点是「补完一份缓存」和「启动 1 分钟后」，都是后台动作，不阻塞任何交互。
 */
export async function enforceCacheQuota(force = false): Promise<number> {
  if (!bridge.isNative) return 0
  const now = Date.now()
  if (!force && now - lastPruneAt < 10 * 60_000) return 0
  lastPruneAt = now
  if (!networkLooksFine()) {
    void bridge.trace('cache quota 跳过：当前离线/弱网，缓存是唯一歌源，不动它')
    return 0
  }
  const free = await bridge.diskFree()
  const quota = quotaBytes(free)
  const used = await audioCacheSize()
  /* 10% 的滞后：否则会在配额线附近反复删了又补，白磨 IO */
  if (used <= quota * 1.1) return 0
  const target = Math.floor(quota * 0.9)
  const freed = await bridge.cachePrune(target)
  if (freed <= 0) return 0
  void bridge.trace(
    `cache prune ${mb(used)} → ${mb(used - freed)}（配额 ${mb(quota)}，可用 ${mb(free)}）`,
  )
  const dead = await sweepIndexes()
  if (dead > 0) void bridge.trace(`cache 索引清理 ${dead} 条（文件已淘汰）`)
  return freed
}
