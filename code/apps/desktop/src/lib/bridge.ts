/**
 * 平台桥接层：所有对原生能力的调用集中在此。
 *
 * 三个宿主，同一个命令表：
 *   桌面 Tauri → `invoke`（Rust 命令，见 src-tauri/src/lib.rs）
 *   安卓壳     → `androidInvoke`（Kotlin 命令，见 apps/android/.../Bridge.kt）
 *   浏览器预览 → mock（纯前端开发调试用）
 *
 * 上层只认 `invoke(cmd, args)` 与下面这些语义化的方法，
 * 因此「界面复用」在安卓上是真的复用，不是重写一套。
 */
import type { LocalTrack, ScanResult } from '@shuyin/core'
import { androidInvoke, isAndroid, lastKnownPlayerState, onNative } from './native/android'
import { toast } from './toast'
import { isIOS } from './shellMode'

export const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
export { isAndroid }

/**
 * macOS 桌面端。iPadOS 13+ 的 Safari 也会伪装成 Macintosh UA，
 * 但那类环境没有 __TAURI_INTERNALS__，而这里只被桌面分支消费，误判无害。
 */
export const isMac =
  isTauri && !isIOS && typeof navigator !== 'undefined' && /Macintosh/.test(navigator.userAgent)

/**
 * 真·桌面（Windows / macOS / Linux）。
 *
 * **不能拿 `isTauri` 当「桌面」判据**：iOS 也是 Tauri 打的，WKWebView 里同样注入
 * `__TAURI_INTERNALS__`，于是所有「桌面专属」的 UI 会整块漏到 iPhone 上——
 * 音乐桌面 / 桌面歌词 / 快捷键 / 换缓存目录 / 全屏按钮 / 添加文件夹，全都是
 * 点了没反应的死开关（用户 2026-11-24：「iPhone 端设置里面还残留有快捷键功能，
 * iPhone 端功能应该和安卓端一样」）。
 *
 * 手机上要跟安卓一模一样，判据统一走这个；「手机」用 `isAndroid || isIOS`。
 */
export const isDesktop = isTauri && !isIOS

/** 有原生能力（桌面或安卓），即「不是浏览器预览」 */
export const isNative = isTauri || isAndroid

export type ScanScope = 'fast' | 'full' | 'custom'

/** `probe_audio_url` 的返回：读到的字节 + 整首字节数 + Content-Type + 文件头里读出的时长 */
export interface ProbeAudioInfo {
  got: number
  /** 0 = 服务端没给长度（这时跳过「是不是这首歌」的校验） */
  total: number
  contentType: string
  status: number
  /** 秒；0 = 这个封装里读不出来（m4a 的 moov 在尾部、或者数据不够） */
  duration: number
  /** 音频文件自己写的标题；空串 = 这个封装里没有标签（跳过名字校验） */
  title: string
  /** 音频文件自己写的歌手；空串同上 */
  artist: string
}

/**
 * 「其他应用打开」送进来的文件（安卓 `intent://VIEW|SEND`）。
 * 原生已经把它拷进 `cache/inbox`，`path` 可以直接读。
 */
export interface IncomingFile {
  /** 原生生成的去重号：同一个文件可能既被「取」到又被「推」过来 */
  id: string
  path: string
  /** 原始文件名（带后缀），拿来当音源名 */
  name: string
  size: number
  /** 内容里能不能找到洛雪脚本的痕迹（`@name` / `module.exports` / `musicUrl`） */
  source: boolean
  /**
   * 暂存失败的原因（读不出来 / 超过 32MB / 写不进暂存目录）。
   *
   * 以前这几条路上原生是**静默 return**，用户点完「用疏音打开」什么都不发生，
   * 只能得到「打不开」这个结论。现在把原因带回来，前端提示一句——
   * 至少能分清是权限、格式还是文件太大。
   */
  error?: string
}

export async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (isTauri) {
    const { invoke } = await import('@tauri-apps/api/core')
    return invoke<T>(cmd, args)
  }
  if (isAndroid) return androidInvoke<T>(cmd, args)
  return mockInvoke<T>(cmd, args)
}

/* ------------------------------------------------------------------ */
/* Mock（浏览器开发用）                                                 */
/* ------------------------------------------------------------------ */

const MOCK_TITLE_A = ['夜航西飞', '云层很薄', '城市光带', '引擎声', '座位上的编号', '最后一次远行', '灯火留在身后', '风从舷窗的缝隙里穿过', '而我一直没有回头', '沉默的跑道', '云上的日出', '潮汐表', '北纬五十度', '远洋信件']
const MOCK_ARTISTS = ['陈默', '岛屿与海', '白鲸乐队', '周屿', 'Seabird', 'Aria Tang']
const MOCK_ALBUMS = ['岛屿与海', '夜航西飞', '风与航线', 'Signals', '潮汐']

const MOCK_LYRICS = `[00:12.20]我们把灯火留在身后
[00:18.60]夜航向西 云层很薄
[00:25.10]你数着座椅上的编号
[00:31.80]说这是最后一次远行
[00:38.40]如果云会记得
[00:44.90]我们曾在这里停留过
[00:52.30]风从舷窗的缝隙里穿过去
[00:59.10]而我一直没有回头
[01:06.40]直到城市变成一条光带
[01:13.20]才明白那不是告别
[01:20.60]云上的日出很慢
[01:27.30]慢到可以说完一生`

function mockTracks(count: number, dir: string): LocalTrack[] {
  const list: LocalTrack[] = []
  for (let i = 0; i < count; i++) {
    const fmt = (['flac', 'mp3', 'flac', 'm4a', 'ogg', 'wav'] as const)[i % 6]
    list.push({
      id: 't' + i + '_' + dir.length,
      path: dir + '/track-' + String(i).padStart(3, '0') + '.' + fmt,
      title: MOCK_TITLE_A[i % MOCK_TITLE_A.length] + (i >= MOCK_TITLE_A.length ? ' (' + (Math.floor(i / MOCK_TITLE_A.length) + 1) + ')' : ''),
      artist: MOCK_ARTISTS[i % MOCK_ARTISTS.length],
      album: MOCK_ALBUMS[i % MOCK_ALBUMS.length],
      duration: 180 + ((i * 37) % 160),
      format: fmt,
      bitrate: fmt === 'flac' ? 1057 : 320,
      sampleRate: 44100,
      cover: null,
      mtime: Date.now() - i * 86400000,
      size: (fmt === 'flac' ? 40 : 8) * 1024 * 1024,
      year: 2020 + (i % 6),
      trackNo: (i % 12) + 1,
      genre: ['民谣', '电子', 'Ambient'][i % 3],
    })
  }
  return list
}

const MOCK_TRACKS = mockTracks(320, 'C:/Users/demo/Music')

let mockPlaying = false
let mockPos = 0
let mockVolume = 0.8

function mockInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  // 频谱要按帧轮询，不能走 120ms 的模拟延迟
  if (cmd === 'spectrum') {
    const t = Date.now() / 1000
    const bands = Array.from({ length: 40 }, (_, i) => {
      const shape = Math.exp(-Math.pow((i - 7) / 11, 2))
      const wobble = 0.45 + 0.55 * Math.abs(Math.sin(t * (1.1 + i * 0.11) + i * 0.55))
      const v = shape * wobble * (mockPlaying ? 1 : 0.05)
      return Math.max(0, Math.min(1, v))
    })
    return Promise.resolve(bands as T)
  }
  return new Promise(resolve => {
    setTimeout(() => {
      switch (cmd) {
        case 'scan_music': {
          const scope = (args?.scope as string) ?? 'fast'
          const dirs = (args?.directories as string[]) ?? []
          const res: ScanResult = {
            total: MOCK_TRACKS.length,
            added: MOCK_TRACKS.length,
            updated: 0,
            removed: 0,
            durationMs: scope === 'full' ? 5200 : 1400,
            incremental: Boolean(args?.incremental),
            roots: dirs.length ? dirs : scope === 'full' ? ['C:\\', 'D:\\', 'E:\\'] : ['C:\\Users\\demo\\Music', 'D:\\Music'],
            skipped: scope === 'full' ? 371 : 88,
            truncated: false,
          }
          resolve(res as T)
          break
        }
        case 'get_tracks':
          resolve(MOCK_TRACKS as T)
          break
        case 'get_track_count':
          resolve(MOCK_TRACKS.length as T)
          break
        case 'get_lyrics':
          resolve({ source: 'lrc', text: MOCK_LYRICS } as T)
          break
        case 'remove_track':
          resolve(undefined as T)
          break
        case 'player_state':
          resolve({
            playing: mockPlaying, position: mockPos, duration: 246, volume: mockVolume,
            trackPath: null, index: -1, ended: false,
          } as T)
          break
        case 'pick_music_folder':
          resolve('C:\\Users\\demo\\Music' as T)
          break
        default:
          if (cmd === 'play_file') { mockPlaying = true; mockPos = 0 }
          else if (cmd === 'pause') mockPlaying = false
          else if (cmd === 'resume') mockPlaying = true
          else if (cmd === 'set_volume') mockVolume = args?.volume as number
          else if (cmd === 'seek') mockPos = args?.positionSecs as number
          resolve(undefined as T)
      }
    }, 120)
  })
}

/* ------------------------------------------------------------------ */
/* 类型化 API                                                          */
/* ------------------------------------------------------------------ */

export interface PlayerStateSnapshot {
  playing: boolean
  position: number
  duration: number
  volume: number
  trackPath: string | null
  trackUrl?: string | null
  index: number
  ended?: boolean
  /** seek 进行中：此时 position 是旧值，前端不要拿它回写进度条 */
  seeking?: boolean
  /** 播放错误（一次性）：格式不支持 / 文件损坏 / 设备异常 */
  error?: string | null
  /** 在线曲目已缓冲到的秒数（本地恒 0），进度条画淡色第二层用 */
  buffered?: number
  /**
   * 原生自己接上了下一首，报它接到的下标（-1 / 缺省 = 没有）。
   *
   * `auto` 走的是前端事先递过去的直链表（`next_prefetch`）；`relayed` 是直链表
   * 空了、原生内嵌 QuickJS 现场取链接上的。两者对前端意义一样：**只对齐下标，
   * 不要再 advance 一次**。iOS 上这两个字段是「切后台回来封面标题不换」的解药。
   */
  auto?: number
  relayed?: number
  /** 原生手里「下一首预告表」还剩几首 */
  pf?: number
  /** 原生正在重建输出流（iOS 拔耳机 / 蓝牙改道 / 被打断后恢复） */
  rebuilding?: boolean
  /** 原生当前的播放意图（用户/系统是不是要出声） */
  want?: boolean
  endReason?: 'natural' | 'sleep'
  /** 前端交来的待播目标下标（-1 / 缺省 = 没有；Android 没有这个字段） */
  pending?: number
}

export interface ScanProgressPayload {
  found: number
  parsed: number
  currentDir?: string
}

export interface LyricsRawPayload {
  source: 'lrc' | 'embedded' | 'none'
  text: string
}

export const bridge = {
  invoke,
  isTauri,
  isDesktop,
  isAndroid,
  /* 设置页等地方要判「是不是 iPhone 壳」；从 bridge 上取比各处 import shellMode 少一层 */
  isIOS,
  isMac,
  isNative,

  async scanMusic(scope: ScanScope, directories: string[], incremental: boolean): Promise<ScanResult> {
    return invoke<ScanResult>('scan_music', { scope, directories, incremental })
  },
  async getTracks(): Promise<LocalTrack[]> {
    return invoke<LocalTrack[]>('get_tracks')
  },
  async getTrackCount(): Promise<number> {
    return invoke<number>('get_track_count')
  },
  async getLyrics(trackId: string): Promise<LyricsRawPayload> {
    return invoke<LyricsRawPayload>('get_lyrics', { trackId })
  },
  async removeTrack(trackId: string): Promise<void> {
    return invoke('remove_track', { trackId })
  },
  async pickMusicFolder(): Promise<string | null> {
    return invoke<string | null>('pick_music_folder')
  },
  /**
   * 告诉 Rust「界面在不在前台」。
   *
   * 只为一件事服务：`player://state` 那条 250ms 广播线程在 iOS 上要跟着停。
   * App 进后台后 WebView 的 JS 被系统冻住，继续推只是把脚本堆在被挂起的
   * WebContent 进程里。桌面/安卓也有这条命令，但那边没有副作用。
   */
  async setUiVisible(visible: boolean): Promise<void> {
    return invoke('set_ui_visible', { visible })
  },

  /**
   * 订阅「应用回到前台」（安卓 `MainActivity.onResume` 推的 `app://resume`）。
   *
   * 为什么不用 `visibilitychange` 一条路：安卓后台被系统掐网（Doze / 省电冻结）后
   * 用户把应用拉起来，部分 ROM 上 WebView 的 `visibilitychange` 不会发（页面被冻过、
   * 一直算 hidden），而这一条是原生 onResume 同步推的，一定收得到。
   * 播放器靠它把「断网期间没取到链的那一首」立刻重试（见 PlayerProvider 的 netBack）。
   */
  onAppResume(cb: () => void): () => void {
    if (!isAndroid) return () => {}
    return onNative('app://resume', () => cb())
  },

  /**
   * 取走原生攒下的「后台播放」历史记录（读完即删）。
   *
   * iOS 把 WebView 冻住之后前端那条 `recordHistory` 根本不会跑，原生在
   * 「真的出声」那一刻自己记了一份待办（`history-pending.jsonl`）。
   * 启动和每次回到前台拉一次，并进正式历史（见 lib/history.ts）。
   *
   * 安卓没有这条命令（那边 JS 在后台照跑，记历史本来就是它的事），
   * 失败一律当「没有待办」处理。
   */
  async historyTakePending(): Promise<Array<Record<string, unknown>>> {
    if (!isTauri) return []
    return invoke<Array<Record<string, unknown>>>('history_take_pending').catch(() => [])
  },

  /**
   * 页面重载后把原生的「最新代号」清零（见 PlayerProvider 里 `epochRef` 的注释）。
   *
   * iOS 会把整个 WebView 重载（`boot.html` 又打一遍），而 Rust 进程不动：
   * 前端从 1 重新数，原生还停在 6/26，之后每一次点歌都被当成过期请求丢掉
   * （2026-12-10：`play skipped idx=7 ep=4 < latest=6`，点了两次才出声）。
   *
   * 安卓没有这条命令（那边 WebView 不重载）；失败一律忽略。
   */
  async playerEpochReset(): Promise<void> {
    if (!isTauri) return
    await invoke('player_epoch_reset').catch(() => {})
  },

  /**
   * 原生落的断点快照（见 Rust `resume.rs`）：`{index, pos, dur, playing, at}`。
   *
   * 进程被 iOS 回收之后原生手里什么都没有，前端只能从 0 开始加载——用户看到的
   * 就是「打开应用又重新加载这首歌，从头开始播放」。这份快照由音频线程每 3 秒
   * 写一次，正好覆盖「被杀那一刻」。
   *
   * 安卓没有这条命令；读不到就返回 null，恢复逻辑按原来的走。
   */
  async resumeState(): Promise<{ index: number; pos: number; dur: number; playing: boolean; netWait?: boolean; stalled?: boolean; at: number } | null> {
    if (!isTauri) return null
    return invoke<{ index: number; pos: number; dur: number; playing: boolean; netWait?: boolean; stalled?: boolean; at: number } | null>('resume_state')
      .catch(() => null)
  },

  async playerState(): Promise<PlayerStateSnapshot> {
    /*
     * 字段名归一化。
     *
     * 桌面 Rust 回的是 camelCase（`trackPath`），安卓 `Bridge.kt` 直接把
     * `PlaybackService.snapshot` 那个 JSONObject 原样吐出来——里面是
     * `track_path` / `track_url`。以前没人读这个字段所以没露馅，但
     * 「原生是不是还挂着一个活的音源」正是靠它判断（见 PlayerProvider 的
     * 会话接管），不归一化就等于安卓上永远判「没有」。
     */
    const raw = await invoke<PlayerStateSnapshot & {
      track_path?: string | null
      track_url?: string | null
    }>('player_state')
    return {
      ...raw,
      trackPath: raw.trackPath ?? raw.track_path ?? null,
      trackUrl: raw.trackUrl ?? raw.track_url ?? null,
    }
  },
  /**
   * 加载并播放某首。
   * opts.startAt：从第几秒开始（恢复上次进度）；
   * opts.autoplay=false：只加载并停在 startAt，等用户点播放。
   */
  async playFile(
    path: string, index: number,
    opts?: { startAt?: number; autoplay?: boolean; epoch?: number },
  ): Promise<void> {
    return invoke('play_file', {
      path,
      index,
      startAt: opts?.startAt ?? 0,
      autoplay: opts?.autoplay ?? true,
      epoch: opts?.epoch ?? 0,
    })
  },
  /**
   * 在线曲目：直链流式播放（Rust 侧用 HTTP Range 边下边解，可拖进度）。
   * durationHint 来自平台搜索结果（秒），远端拿不到权威时长只能靠它。
   */
  async playUrl(
    url: string,
    index: number,
    opts?: { durationHint?: number; startAt?: number; autoplay?: boolean; epoch?: number },
  ): Promise<void> {
    return invoke('play_url', {
      url,
      index,
      durationHint: opts?.durationHint ?? 0,
      startAt: opts?.startAt ?? 0,
      autoplay: opts?.autoplay ?? true,
      epoch: opts?.epoch ?? 0,
    })
  },
  /**
   * 在线取链开始前把「我要播第 index 首」同步告诉原生。
   *
   * iOS 在锁屏后会冻住 WKWebView，`resolvePlayUrl` 的 promise 回不来；原生靠这份
   * pending 目标在后台用原料链接力取链（`player.rs::try_pending_relay`）。
   * `want=false`（暂停态预加载）只记目标，后台不会擅自出声。
   */
  async setPendingTarget(
    index: number,
    opts?: { epoch?: number; want?: boolean; id?: string },
  ): Promise<void> {
    if (!isNative) return
    try {
      await invoke('set_pending_target', {
        index,
        epoch: opts?.epoch ?? 0,
        want: opts?.want ?? true,
        id: opts?.id ?? '',
      })
    } catch { /* 桌面/旧原生没有这条命令：不影响正常取链 */ }
  },
  /** 换队列 / 作废旧下标时清掉原生待播目标；resetRelay 同时清挂起 relay 与游标。 */
  async clearPendingTarget(resetRelay = false): Promise<void> {
    if (!isNative) return
    try {
      await invoke('clear_pending_target', { resetRelay })
    } catch { /* 旧原生没有这条命令 */ }
  },
  /**
   * 暂停 / 续播。
   *
   * `epoch` 是**用户意图的代号**（见 PlayerProvider 的 epochRef）：原生拿它丢弃
   * 「迟到的加载」——用户按了暂停之后，还在路上的 `play_url` 一到就会自己出声，
   * 那正是「暂停了过几秒又响」。代号比当前小的 open 一律不执行。
   */
  async pause(epoch?: number, why = ''): Promise<void> { return invoke('pause', { epoch: epoch ?? 0, why }) },
  /**
   * 恢复播放。返回「原生手里到底有没有播放器」。
   *
   * iOS 侧（Rust）会答 `true/false`；安卓/桌面那条命令没有返回值（Kotlin 里是
   * Unit），拿到的就是 null——那不是「失败」，一律当 `true` 处理，让老路照旧。
   *
   * 为什么要这个答案：播放器已经被 Stop 收掉 / 上一轮加载失败时，`resume` 是
   * **静默空操作**。前端以前只能等 900ms 的回查超时再推倒重来，用户听到的是
   * 「咔一下、转圈、又从头放一遍」（2026-11-24 反馈）。有了这个返回值，当场
   * 就能决定「直接重新加载」。
   */
  async resume(epoch?: number, why = ''): Promise<boolean> {
    const r = await invoke<boolean | null | undefined>('resume', { epoch: epoch ?? 0, why })
    return r !== false
  },
  /**
   * 把前端的关键节点写进原生日志（安卓是 `lock.log`）。
   *
   * 「歌自己停了」这类问题两头都要看：原生的 `setPlaying want=…` 只说**停了**，
   * 谁让它停的只有前端知道（换歌前的静音？定时器？某个 effect？）。两端共用一个
   * 时间轴才对得上时序，否则只能靠猜。
   */
  async trace(msg: string): Promise<void> {
    /*
     * iOS 也要能记：安卓落自己的 trace，Tauri 端（桌面 + iOS）落 diag_log
     * （同一个 app.log，512KB 自动轮换）。以前 `if (!isAndroid) return` 把
     * iOS 的 `pf plan/send=`、`auto 对齐` 全吞了——「后台只播几首就停」这类
     * 问题在 iPhone 上完全无法取证（2026-11-24）。
     */
    if (isAndroid) {
      try { await invoke('trace', { msg }) } catch { /* 日志写不进去不影响播放 */ }
      return
    }
    if (!isTauri) return
    try { await invoke('diag_log', { event: 'trace', detail: msg }) } catch { /* 日志写不进去不影响播放 */ }
  },
  async stop(): Promise<void> { return invoke('stop') },
  async seek(secs: number): Promise<void> { return invoke('seek', { positionSecs: secs }) },
  async setVolume(v: number): Promise<void> { return invoke('set_volume', { volume: v }) },

  /** 频谱快照：40 个频段，0..1（暂停/停止时全 0） */
  async spectrum(): Promise<number[]> {
    try {
      return await invoke<number[]>('spectrum')
    } catch {
      return []
    }
  },

  /**
   * 探测在线直链是否真的能播（Rust 侧发一个 Range 请求看有没有字节回来）。
   * 取链成功 ≠ 能播：平台经常回 403 / 空 body / HTML 错误页，必须落地验一次。
   *
   * 返回里带 `total`（整首字节数），用来反算平均码率、判断「这个文件是不是这首歌」。
   * 浏览器预览版没有网络代理，按「能播」返回、`total=0` 让上层跳过校验。
   */
  async probeAudioInfo(url: string): Promise<ProbeAudioInfo> {    if (!isNative) return { got: 1, total: 0, contentType: '', status: 200, duration: 0, title: '', artist: '' }
    return invoke<ProbeAudioInfo>('probe_audio_url', { url })
  },

  /** 本地音频文件的真实时长（秒）。缓存校验用，读不出来按 0 */
  async localAudioDuration(path: string): Promise<number> {
    if (!isNative) return 0
    return invoke<number>('local_audio_duration', { path }).catch(() => 0)
  },

  /**
   * 本地音频文件自己写的标题/歌手。安卓侧没有对应命令（要 MediaMetadataRetriever，
   * 而缓存校验在手机上不划算）——读不到就返回空，调用方跳过名字校验。
   */
  async localAudioTags(path: string): Promise<{ title: string; artist: string }> {
    if (!isTauri) return { title: '', artist: '' }
    try {
      const r = await invoke<[string, string]>('local_audio_tags', { path })
      return { title: r?.[0] || '', artist: r?.[1] || '' }
    } catch {
      return { title: '', artist: '' }
    }
  },

  /* ---- 音源脚本导入（只此一个入口：清单式存储，改文件夹不认） ---- */
  async sourcesDefaultDir(): Promise<string> {
    return invoke<string>('sources_default_dir')
  },
  /** 选本地 .js 文件导入，返回导入后的音源名（可多个） */
  async importSourceFiles(): Promise<string[]> {
    if (!isNative) return []
    return invoke<string[]>('import_source_files')
  },
  /** 粘贴脚本文本导入 */
  async importSourceText(name: string, code: string): Promise<string> {
    return invoke<string>('import_source_text', { name, code })
  },
  /** 用 URL 导入脚本 */
  async importSourceUrl(url: string, name?: string): Promise<string> {
    return invoke<string>('import_source_url', { url, name: name ?? null })
  },
  /**
   * GitHub / Gitee 仓库目录：列出目录里的 .js（导入前给用户看一眼）。
   * 只列公开仓库，最多 30 个；单脚本直链仍走 importSourceUrl。
   */
  async sourceRepoList(url: string): Promise<{
    host: string
    repo: string
    items: Array<{ name: string; url: string }>
  }> {
    return invoke('source_repo_list', { url })
  },
  /** GitHub / Gitee 仓库目录：只下载确认勾选的脚本名 */
  async sourceRepoImport(url: string, selected: string[]): Promise<{ names: string[]; errors: string[] }> {
    return invoke('source_repo_import', { url, selected })
  },
  async deleteSourceScript(path: string): Promise<void> {
    return invoke('delete_source_script', { path })
  },
  /** 音源清单（名字 + 代码，供配置包备份） */
  async listSourceScripts(): Promise<Array<{ path: string; name: string; code: string }>> {
    if (!isNative) return []
    return invoke<Array<{ path: string; name: string; code: string }>>('list_source_scripts').catch(() => [])
  },

  /* ---- 下载 ---- */
  /**
   * 下载目录。不传 = **系统「下载」文件夹**；传了就用它（Rust 侧会建好）。
   * 用户在设置里选的自定义目录就走这个参数。
   */
  async downloadsDir(dir?: string): Promise<string> {
    if (!isNative) return ''
    return invoke<string>('downloads_dir', { dir: dir ?? null })
  },
  /**
   * 安卓：拉起系统文件夹选择器换下载目录（SAF 授权会持久化）。
   *
   * 桌面返回 null——那边走 Tauri 的目录对话框，不经过这里。
   * 返回值里 `cancel=true` 表示用户按了返回、没选。
   */
  async downloadsPickDir(): Promise<{ dir: string; custom: boolean; cancel: boolean } | null> {
    if (!isAndroid) return null
    return invoke<{ dir: string; custom: boolean; cancel: boolean }>('download_pick_dir')
  },
  /** 安卓：清掉自选目录，回到公共「音乐/疏音」。桌面返回 null（前端自己处理默认） */
  async downloadsResetDir(): Promise<string | null> {
    if (!isAndroid) return null
    return invoke<string>('downloads_reset_dir')
  },
  /** 安卓：当前目录 + 是不是自选的。启动时以原生为准，避免 localStorage 里的旧路径带偏 */
  async downloadsState(): Promise<{ dir: string; custom: boolean } | null> {
    if (!isAndroid) return null
    return invoke<{ dir: string; custom: boolean }>('downloads_state')
  },
  /** 下载在线曲目到 dest（分段并发）。返回写入字节数 */
  async downloadTrack(url: string, dest: string): Promise<number> {
    if (!isNative) throw new Error('网页预览版不能下载，请用桌面端')
    return invoke<number>('download_track', { url, dest })
  },
  /** 查下载进度：[已写, 总量]；没有任务返回 null */
  async downloadProgress(dest: string): Promise<[number, number] | null> {
    if (!isNative) return null
    return invoke<[number, number] | null>('download_progress', { dest })
  },

  /* ---- 播放缓存（听过的歌留一份在本地） ---- */
  /** 命中缓存返回文件路径，否则 null */
  async cacheLookup(key: string, ext: string): Promise<string | null> {
    if (!isNative) return null
    return invoke<string | null>('cache_lookup', { key, ext })
  },
  /** 申请一个缓存落点（后台补缓存时用） */
  async cacheSlot(key: string, ext: string): Promise<string> {
    if (!isNative) return ''
    return invoke<string>('cache_slot', { key, ext })
  },
  /** 删掉某一条缓存（缓存里那份其实是另一首歌时用） */
  async cacheDrop(key: string, ext: string): Promise<boolean> {
    if (!isNative) return false
    return invoke<boolean>('cache_drop', { key, ext }).catch(() => false)
  },
  /** 缓存占用字节数 */
  async cacheSize(): Promise<number> {
    if (!isNative) return 0
    return invoke<number>('cache_size')
  },
  /** 清空播放缓存，返回释放的字节数（不动用户下载目录） */
  async cacheClear(): Promise<number> {
    if (!isNative) return 0
    return invoke<number>('cache_clear')
  },
  /** 缓存目录所在卷的可用字节（0 = 取不到） */
  async diskFree(): Promise<number> {
    if (!isNative) return 0
    return invoke<number>('disk_free').catch(() => 0)
  },
  /**
   * 把缓存目录削到 `maxBytes` 以内：按**最后使用时间**从旧到新删。
   * 返回释放的字节数（0 = 本来就没超）。
   */
  async cachePrune(maxBytes: number): Promise<number> {
    if (!isNative) return 0
    return invoke<number>('cache_prune', { maxBytes }).catch(() => 0)
  },
  /** 批量查路径还在不在（删完缓存清理索引用的，一次 IPC） */
  async cacheStat(paths: string[]): Promise<boolean[]> {
    if (!isNative || !paths.length) return []
    return invoke<boolean[]>('cache_stat', { paths }).catch(() => [])
  },
  /**
   * 旧版本缓存误落到公共音乐目录的副本：[个数, 字节数]。
   *
   * 0.6.96 及更早，缓存下载复用了「下载」那条命令，文件被发布成
   * `Music/疏音/online_*.mp3`（缓存目录一直是空的）。新版本不再生成，
   * 但已经躺下的那些要能让用户自己收掉。
   */
  async cacheCopies(): Promise<[number, number]> {
    if (!isAndroid) return [0, 0]
    const r = await invoke<{ count: number; bytes: number }>('cache_orphans', {}).catch(() => null)
    return r ? [Number(r.count) || 0, Number(r.bytes) || 0] : [0, 0]
  },
  /** 删掉上面那些副本（只认 `online_` 前缀，不会碰到用户自己下载的歌） */
  async purgeCacheCopies(): Promise<[number, number]> {
    if (!isAndroid) return [0, 0]
    const r = await invoke<{ count: number; bytes: number }>('cache_orphans_clean', {}).catch(() => null)
    return r ? [Number(r.count) || 0, Number(r.bytes) || 0] : [0, 0]
  },
  /**
   * 当前缓存目录 + 是不是用户自选的（设置页据此显示「恢复默认」）。
   * 默认 = 数据目录下的 cache\audio，和音源清单同一个家。
   */
  async cacheDir(): Promise<{ dir: string; custom: boolean }> {
    if (!isNative) return { dir: '', custom: false }
    return invoke<{ dir: string; custom: boolean }>('cache_dir')
  },
  /** 换缓存目录；传空恢复默认。已有缓存会一起搬过去，返回新目录 + 搬迁统计 */
  async cacheSetDir(dir: string | null): Promise<{ dir: string; custom: boolean; moved: number; failed: number }> {
    /*
     * 只有桌面能换。安卓的缓存目录是应用私有目录（系统不让普通应用往任意路径
     * 写缓存），命令表里那条 `cache_set_dir` 也只是个占位；网页预览更没有落盘。
     * 这里直接说人话，别再让上层去撞底层实现。
     */
    if (!isTauri) throw new Error(isAndroid ? '手机上不支持更换缓存目录' : '网页预览版不支持更换缓存目录')
    return invoke<{ dir: string; custom: boolean; moved: number; failed: number }>(
      'cache_set_dir',
      { dir: dir && dir.trim() ? dir.trim() : null },
    )
  },
  /** 写 .lrc 文件（覆盖） */
  /** 选保存位置（配置包导出）。浏览器预览返回 null */
  async pickSaveFile(defaultName?: string): Promise<string | null> {
    if (!isNative) return null
    return invoke<string | null>('pick_save_file', { defaultName: defaultName ?? null })
  },
  /** 写任意路径文本（配置包导出） */
  async writeTextAbs(path: string, text: string): Promise<void> {
    return invoke('write_text_abs', { path, text })
  },

  /**
   * 桌面分享卡片落盘：canvas 画好的 PNG（base64）存进系统下载目录。
   *
   * 桌面没有系统分享面板，用户要拿到卡片图只能靠存成文件（iOS / 安卓走
   * `shareImage` 原生面板，不走这条）。返回**实际写到的路径**，用于提示。
   * 失败抛异常，调用方兜底提示。
   */
  async saveImage(b64: string, filename: string): Promise<string> {
    if (!isNative) throw new Error('网页预览版不能保存，请用桌面端')
    return invoke<string>('save_image', { b64, filename })
  },

  /**
   * 读任意本地文件为 **base64**。
   *
   * 单独一条、不合并进 `read_bin_abs`：后者三端返回形状不同（桌面是数字数组、
   * 安卓是 base64），而这里只要 base64 —— 分享卡片要把封面塞进 `data:` URL
   * 喂给 canvas（跨源图片直接画会污染画布，`toDataURL()` 当场抛异常）。
   * 一张 500KB 的封面转成数字数组就是几 MB 的 JSON，纯浪费。
   */
  async readB64Abs(path: string): Promise<string | null> {
    if (!isNative || !path) return null
    try {
      const s = await invoke<string | null>('read_b64_abs', { path })
      return s || null
    } catch {
      return null
    }
  },

  /**
   * 写 .lrc。返回**实际写到的路径**（安卓上歌词落在「下载/疏音」，
   * 和歌曲不在同一个目录，见 `DownloadStore.textDir`；桌面端就写 `dest`）。
   */
  async saveLyricsFile(path: string, text: string): Promise<string | null> {
    if (!isNative) throw new Error('网页预览版不能保存，请用桌面端')
    return invoke<string | null>('save_lyrics_file', { path, text })
  },

  /**
   * 在资源管理器中定位文件。
   *
   * 安卓上没有这个能力（见 `Paths.kt`）：能映射成 document uri 的就交给文件管理器，
   * 不能的（私有目录、Android/data）把路径写进剪贴板。前端按返回结果给提示——
   * 点了没反应比"打不开"更让人摸不着头脑。
   */
  async revealInFolder(path: string): Promise<void> {
    /*
     * iOS：没有「文件管理器定位」这回事——但**不能就这么空转**。
     * 下载页那颗按钮在 iPhone 上写的是「复制路径」，点了却什么都不发生，
     * 用户会以为下载坏了。这里真去写剪贴板（「文件」App 里粘一下就能定位）。
     */
    if (isIOS) {
      if (!path || !path.trim()) {
        toast('还没有下载目录', { bad: true })
        return
      }
      try {
        await navigator.clipboard.writeText(path)
        toast('已复制路径，可在「文件」App 里找', { ok: true })
      } catch {
        toast('复制失败', { bad: true })
      }
      return
    }
    if (isTauri) {
      const { revealItemInDir } = await import('@tauri-apps/plugin-opener')
      await revealItemInDir(path)
      return
    }
    if (!isAndroid) return
    if (!path || !path.trim()) {
      toast('还没有选择路径', { bad: true })
      return
    }
    try {
      const r = await invoke<{ opened: boolean; copied: boolean }>('reveal_path', { path })
      if (r?.opened) toast('已在文件管理器中打开', { ok: true })
      else if (r?.copied) toast('已复制路径', { ok: true })
      else toast('无法打开该路径', { bad: true })
    } catch (e) {
      toast(e instanceof Error ? e.message : '无法打开该路径', { bad: true })
    }
  },

  /**
   * 订阅「桌面歌词（画中画）被原生单方面关掉」。
   *
   * 只有 iOS 用得上：用户在画中画窗口上按了 ×，原生把开关真值改成关并回传
   * 一条事件，界面上的开关得跟着灭——否则就是「开关显示和实际不一致」。
   * 安卓那条走 `float://state`（见 ImmersivePlayer）。
   */
  onPipState(cb: (on: boolean) => void): () => void {
    if (!isTauri) return () => {}
    let unlisten: (() => void) | null = null
    let disposed = false
    import('@tauri-apps/api/event').then(({ listen }) => {
      if (disposed) return
      listen<{ on?: boolean }>('pip://state', e => cb(!!e.payload?.on)).then(u => {
        if (disposed) u(); else unlisten = u
      })
    })
    return () => { disposed = true; unlisten?.() }
  },

  /**
   * 订阅「用户点了画中画上的回到 App」。
   *
   * 原生先把窗口放大回应用的动画挂起 150ms 等我们切页（见
   * `ShuyinLyricsPiP.restoreUserInterfaceForPictureInPictureStop…`），
   * 这里收到就打开播放页——动画落点直接是播放页，不再黑一下再跳。
   */
  onPipRestore(cb: () => void): () => void {
    if (!isTauri) return () => {}
    let unlisten: (() => void) | null = null
    let disposed = false
    import('@tauri-apps/api/event').then(({ listen }) => {
      if (disposed) return
      listen('pip://restore', () => cb()).then(u => {
        if (disposed) u(); else unlisten = u
      })
    })
    return () => { disposed = true; unlisten?.() }
  },

  /** 订阅播放状态事件 */
  onPlayerEvent(cb: (e: { event: string; payload: unknown }) => void): () => void {
    /*
     * **处理一帧状态时抛异常，不能把整条事件流带走。**
     *
     * `player://state` 是播放器唯一的真相来源：`playing` / 位置 / 时长 / 曲终 /
     * 错误全从这儿来。回调里任何一处意料之外的异常（某一帧字段是 null、
     * 上游数组越界）以前会一路抛到宿主的事件分发里 —— 轻则这一帧丢了，
     * 重则监听被解除，之后**再也没有任何状态帧**：界面冻在最后一帧，
     * 歌还在响，点暂停却像没反应。音乐播放器不能因为一次渲染逻辑出错就失联。
     *
     * 这里兜住：记一笔，继续听下一帧。真正的错误处理（重试 / 跳下一首）
     * 在 PlayerProvider 里，不依赖异常传播。
     */
    const safe = (e: { event: string; payload: unknown }) => {
      try {
        cb(e)
      } catch (err) {
        console.error('[player event] 状态帧处理异常，已忽略并继续接收', err)
      }
    }
    if (isAndroid) {
      // 首帧先补一条「当前真实状态」：原生每 250ms 才推一次，
      // 界面刚起来那一瞬若拿到空状态，恢复出来的曲目会被判成「没在播」。
      const first = lastKnownPlayerState()
      if (first) safe({ event: 'player://state', payload: first })
      return onNative('player://state', payload => safe({ event: 'player://state', payload }))
    }
    if (!isTauri) {
      const t = setInterval(() => {
        if (mockPlaying) {
          mockPos += 1
          if (mockPos >= 246) mockPos = 0
        }
        safe({ event: 'player://state', payload: { playing: mockPlaying, position: mockPos, duration: 246, volume: mockVolume, trackPath: null, index: -1 } })
      }, 1000)
      return () => clearInterval(t)
    }
    let unlisten: (() => void) | null = null
    let disposed = false
    import('@tauri-apps/api/event').then(({ listen }) => {
      if (disposed) return
      listen('player://state', (e) => safe({ event: 'player://state', payload: e.payload })).then(u => {
        if (disposed) u(); else unlisten = u
      })
    })
    return () => { disposed = true; unlisten?.() }
  },

  /* ---- 系统分享（安卓 / iOS）---- */

  /**
   * 拉起系统分享面板。
   *
   * 以前前端直接 `navigator.share(...)`：那是 **Google Chrome 浏览器**的 API，
   * WebView 里根本没有这个对象，于是每次都掉到「复制文本」的兜底上——
   * 用户点了分享，界面一动不动，看起来就是「按钮点不了」。
   * 安卓走 `Intent.ACTION_SEND` + 选择器（`Bridge.kt`）。
   *
   * iOS 以前一直没接：iPhone 上点分享只是静默复制一句文本，微信/备忘录都进不去。
   * 现在同名命令 `share_text` 由 Rust 侧实现（`ios_share.rs`，
   * `UIActivityViewController`），两端参数表一致。
   *
   * 返回 false 表示这个宿主没有系统分享（桌面），调用方自己退回复制文本。
   */
  async shareText(opts: { text: string; title?: string; chooser?: string }): Promise<boolean> {
    if (!isAndroid && !isIOS) return false
    /* iOS 的 Rust 命令返回 `Result<(), String>`，没有值可取；安卓那边返回 true。 */
    await invoke<unknown>('share_text', {
      text: opts.text,
      title: opts.title ?? '',
      chooser: opts.chooser ?? '分享到',
    })
    return true
  },

  /**
   * 拉起系统分享面板，内容是**一张图**（base64 PNG）。
   *
   * 为什么不做成「文本 + 图片」一条：微信收到带附件的 `ACTION_SEND` 时只认附件，
   * 文字会被丢掉；真要两句说明就随附 `text`（安卓放 `EXTRA_TEXT`，iOS 作为
   * 第二个 activity item），由目标 App 自己决定要不要。
   *
   * 桌面没有系统分享面板，返回 false（调用方退回复制文本）。
   */
  async shareImage(opts: { b64: string; text?: string; filename?: string }): Promise<boolean> {
    if (!isAndroid && !isIOS) return false
    await invoke<unknown>('share_image', {
      b64: opts.b64,
      text: opts.text ?? '',
      filename: opts.filename ?? 'shuyin-share.png',
    })
    return true
  },

  /* ---- 其他应用「打开方式」送进来的文件（安卓 / iOS / macOS）---- */

  onMacOpenFile(take: () => void): () => void {
    let disposed = false
    let off: (() => void) | undefined
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      off = await listen('app://open-file', take)
      if (disposed) off()
      else take() // 补取挂载后、监听就绪前收到的文件
    })
    return () => { disposed = true; off?.() }
  },

  /** 取走原生暂存的文件信息。冷启动早于 WebView 的事件也能在这里取到。 */
  async takeOpenFile(): Promise<IncomingFile | null> {
    if (!isNative) return null
    try {
      return await invoke<IncomingFile | null>('take_open_file')
    } catch {
      return null
    }
  },

  /** 把暂存的音源脚本导入清单，返回最终落下的名字 */
  async importSourceStaged(path: string, name?: string): Promise<string> {
    if (!isNative) throw new Error('当前环境不能从「其他应用打开」导入')
    return invoke<string>('import_source_staged', { path, name: name ?? '' })
  },

  /* ---- 分享链接唤起（shuyin://song?…）---- */

  /**
   * 取一次分享链接传进来的深链（取走即清空）；没有就 null。
   *
   * 和 `takeOpenFile` 同一套「落盘 + 主动取」的协议：iOS 冷启动时 URL 比
   * WebView 早到，推事件必丢；安卓在 `onCreate/onNewIntent` 里收进静态字段。
   * 前端在启动和每次回到前台时各取一次，两端都不会漏。
   */
  async takeDeeplink(): Promise<string | null> {
    if (!isNative) return null
    try {
      return await invoke<string | null>('take_deeplink')
    } catch {
      return null
    }
  },

  /**
   * 订阅「原生收到一条新的分享深链」（桌面端）。
   *
   * 应用已经开着、窗口本来就是可见的时候，`visibilitychange` 不会触发，
   * 光靠 `takeDeeplink` 的「回到前台再取一次」拿不到链接。原生落盘后
   * 会推一条 `app://deeplink` 事件，这里接住后再去取。
   */
  onDeeplink(cb: (raw: string | null) => void): () => void {
    if (!isTauri) return () => {}
    let unlisten: (() => void) | null = null
    let disposed = false
    import('@tauri-apps/api/event').then(({ listen }) => {
      if (disposed) return
      listen<string>('app://deeplink', e => {
        const raw = typeof e.payload === 'string' ? e.payload : ''
        if (raw) cb(raw)
      }).then(u => {
        if (disposed) u()
        else {
          unlisten = u
          cb(null) // 补取监听就绪前到达的分享链接
        }
      })
    })
    return () => { disposed = true; unlisten?.() }
  },

  /**
   * 选一个歌单文件。
   *
   * `name` 由原生算好回传 —— iOS 的 `file://` URL 里中文是百分号编码的，
   * 前端自己切 basename 会拿到 `%E6%B4%9B…` 这种串（也是音源导入报错的同源问题）。
   */
  async pickPlaylistFile(): Promise<{ path: string; name: string } | null> {
    if (!isNative) return null
    try {
      return await invoke<{ path: string; name: string } | null>('pick_playlist_file')
    } catch {
      return null
    }
  },

  /** 订阅扫描进度事件 */
  onScanProgress(cb: (p: ScanProgressPayload) => void): () => void {
    // 安卓是一次 MediaStore 查询，几百毫秒就回来了，没有进度可言
    if (!isTauri || isAndroid) return () => {}
    let unlisten: (() => void) | null = null
    let disposed = false
    import('@tauri-apps/api/event').then(({ listen }) => {
      if (disposed) return
      listen('scan://progress', (e) => cb(e.payload as ScanProgressPayload)).then(u => {
        if (disposed) u(); else unlisten = u
      })
    })
    return () => { disposed = true; unlisten?.() }
  },
}
