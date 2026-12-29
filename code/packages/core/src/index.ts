/**
 * 疏音 · 共享核心模型
 * 本文件不依赖任何平台 API；平台能力通过 LocalMusicProvider / SettingsStore 接口注入。
 */

/** 音频容器格式（本阶段支持的本地格式） */
export type AudioFormat =
  | 'mp3' | 'aac' | 'm4a' | 'flac' | 'wav' | 'ogg' | 'opus'

/** 本地音轨（扫描归一化后的模型，两端共享） */
export interface LocalTrack {
  /** 稳定主键：优先使用文件路径的哈希，避免数据库自增 id 与增量刷新错位 */
  id: string
  /** 绝对路径（桌面 file:// 或移动 content:// / file://） */
  path: string
  title: string
  artist: string
  album: string
  /** 秒 */
  duration: number
  /** 音频格式标签 */
  format: AudioFormat
  /** kbps；探测不到为 null */
  bitrate: number | null
  /** 采样率 Hz；探测不到为 null */
  sampleRate: number | null
  /** 封面：桌面为封面缓存文件的绝对路径，移动端为媒体库 URI；无封面为 null */
  cover: string | null
  /** 文件修改时间（毫秒），增量扫描据此跳过未变更文件 */
  mtime: number
  /** 文件大小（字节） */
  size: number
  /** 发行年份（标签可得） */
  year?: number | null
  /** 专辑内音轨号 */
  trackNo?: number | null
  /** 流派 */
  genre?: string | null
}

/* ------------------------------------------------------------------ */
/* 歌词                                                                */
/* ------------------------------------------------------------------ */

export type LyricSource = 'lrc' | 'embedded' | 'online' | 'none'

export interface LyricWord {
  /** 绝对秒。增强 LRC 末字可能没有结束标签。 */
  start: number
  end?: number
  /** 在本行文本中的结束位置，按 DOM Range 使用的 UTF-16 计数。 */
  endIndex: number
}

export interface LyricLine {
  /** 起始秒 */
  time: number
  text: string
  words?: LyricWord[]
  /** 逐行歌词的估计演唱时长（秒），仅用于染色，不改变换行或跳播时间。 */
  estimatedDuration?: number
}

export interface LyricsDoc {
  source: LyricSource
  /** 实际提供歌词的平台名称，和音频来源可能不同。 */
  provider?: string
  lines: LyricLine[]
  /** 原始文本（纯文本歌词时 lines 可能为空） */
  plain: string
}

function stampSeconds(min: string, sec: string, frac = ''): number {
  return Number(min) * 60 + Number(sec) + Number(frac.padEnd(3, '0')) / 1000
}

/** 增强 LRC 的尖括号是绝对时刻。连续两个标签之间没有文字时保留停顿。 */
function parseTimedText(content: string, lineStart: number): Pick<LyricLine, 'text' | 'words'> {
  const tags = /<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/g
  let start = lineStart
  let text = ''
  let cursor = 0
  let valid = true
  const words: LyricWord[] = []
  const append = (chunk: string, end?: number) => {
    if (!text) chunk = chunk.trimStart()
    text += chunk
    if (chunk.trim()) words.push({ start, end, endIndex: text.length })
  }
  for (const tag of content.matchAll(tags)) {
    const at = stampSeconds(tag[1], tag[2], tag[3])
    if (cursor && at < start) valid = false
    append(content.slice(cursor, tag.index), at)
    start = at
    cursor = tag.index! + tag[0].length
  }
  if (!cursor) return { text: content }
  append(content.slice(cursor))
  text = text.trimEnd()
  if (!valid || !words.length) return { text }
  words[words.length - 1].endIndex = text.length
  return { text, words }
}

/** 支持多时间标签、[mm:ss:xx] 变体、[offset:毫秒] 和逐字时间。 */
export function parseLrc(text: string): LyricLine[] {
  if (!text) return []
  const out: LyricLine[] = []
  const offset = Number(text.match(/^\s*\[offset:\s*([+-]?\d+)\s*\]/im)?.[1] ?? 0) / 1000
  const tagRe = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    tagRe.lastIndex = 0
    const stamps: number[] = []
    let m: RegExpExecArray | null
    let lastEnd = 0
    while ((m = tagRe.exec(line)) !== null) {
      stamps.push(stampSeconds(m[1], m[2], m[3]))
      lastEnd = tagRe.lastIndex
    }
    if (!stamps.length) continue
    const { text: content, words } = parseTimedText(line.slice(lastEnd).trim(), stamps[0])
    if (!content) continue
    for (const t of stamps) {
      const row: LyricLine = { time: Math.max(0, t - offset), text: content }
      if (words) {
        const shift = t - stamps[0] - offset
        row.words = words.map(w => ({
          start: Math.max(0, w.start + shift),
          end: w.end === undefined ? undefined : Math.max(0, w.end + shift),
          endIndex: w.endIndex,
        }))
      }
      out.push(row)
    }
  }
  return out.sort((a, b) => a.time - b.time)
}

/** 二分查找当前时间对应的歌词行下标（无匹配返回 -1） */
export function activeLyricIndex(lines: LyricLine[], t: number): number {
  let lo = 0
  let hi = lines.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid].time <= t + 0.05) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return ans
}

/** 纯文本歌词（无时间轴）按行拆分 */
export function plainLyricLines(text: string): LyricLine[] {
  return text
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean)
    .map((text, i) => ({ time: -1 - i * 0.001, text }))
}

export const SUPPORTED_EXTENSIONS = [
  'mp3', 'aac', 'm4a', 'flac', 'wav', 'ogg', 'opus'
] as const

export function formatFromPath(path: string): AudioFormat | null {
  const m = /\.([a-z0-9]+)$/i.exec(path)
  if (!m) return null
  const ext = m[1].toLowerCase() as AudioFormat
  return (SUPPORTED_EXTENSIONS as readonly string[]).includes(ext) ? ext : null
}

export interface ScanProgress {
  /** 已发现（遍历中）的文件数 */
  found: number
  /** 已完成元数据解析的歌曲数 */
  parsed: number
  /** 当前正在扫描的目录（用于 UI 展示） */
  currentDir?: string
}

export interface ScanResult {
  /** 本次（全量或增量）扫描入库的歌曲总数 */
  total: number
  /** 新增数 */
  added: number
  /** 更新数（标签或 mtime 变化） */
  updated: number
  /** 移除数（上次存在、本次缺失） */
  removed: number
  /** 扫描耗时（毫秒） */
  durationMs: number
  /** 增量扫描时为 true */
  incremental: boolean
  /** 本次扫描覆盖的根目录（快速 / 全盘 / 指定目录） */
  roots?: string[]
  /** 被判为无效而跳过的文件数（非音频 / 过短 / 录音） */
  skipped?: number
  /** 是否因保护上限提前结束（此时不做缺失清理） */
  truncated?: boolean
  inaccessible?: boolean
}

/** 平台注入的本地音乐能力（桌面 = Tauri Rust 命令；移动 = 原生模块桥接） */
export interface LocalMusicProvider {
  requestPermission(): Promise<boolean>
  scan(options?: { directories?: string[]; incremental?: boolean }): Promise<ScanResult>
  /** 进度事件（可选）：平台可经事件总线推流，前端订阅 */
  onScanProgress?(cb: (p: ScanProgress) => void): () => void
}

/** 平台注入的键值存储 */
export interface SettingsStore {
  get<T>(key: string): Promise<T | null>
  set<T>(key: string, value: T): Promise<void>
}

/* ------------------------------------------------------------------ */
/* 播放队列状态机                                                       */
/* ------------------------------------------------------------------ */

export type RepeatMode = 'sequence' | 'one' | 'shuffle'

export type PlayerEvent =
  | { type: 'started'; queue: LocalTrack[]; index: number }
  | { type: 'track-changed'; queue: LocalTrack[]; index: number }
  | { type: 'play-state'; playing: boolean }
  | { type: 'queue-changed'; queue: LocalTrack[]; index: number }
  | { type: 'shuffle-on' | 'shuffle-off'; queue: LocalTrack[]; index: number }

/**
 * PlaybackQueue —— 播放队列纯函数状态机。
 * 「顺序即真相」：队列数组 + 当前指针，所有变换返回新状态，不原地修改。
 * 播放器引擎只消费 index 与当前曲目，UI 只订阅事件。
 */
export interface QueueState {
  queue: LocalTrack[]
  index: number
  repeat: RepeatMode
  /** shuffle 开启时维护的播放顺序（存 id，跨重排稳定） */
  order: string[]
}

export const initialQueueState: QueueState = {
  queue: [],
  index: -1,
  repeat: 'sequence',
  order: [],
}

export function currentTrack(s: QueueState): LocalTrack | null {
  return s.queue[s.index] ?? null
}

/** 生成随机播放顺序（Fisher-Yates，当前曲保持在首位） */
export function shuffleOrder(queue: LocalTrack[], currentId: string | null): string[] {
  const ids = queue.map(t => t.id)
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[ids[i], ids[j]] = [ids[j], ids[i]]
  }
  if (currentId) {
    const k = ids.indexOf(currentId)
    if (k > 0) {
      ids.splice(k, 1)
      ids.unshift(currentId)
    }
  }
  return ids
}

/** playTracks：从某曲开始播放一个列表（点击列表行为） */
export function playTracks(
  s: QueueState,
  tracks: LocalTrack[],
  startIndex: number
): QueueState & { event: PlayerEvent } {
  const queue = tracks.slice()
  const order = s.repeat === 'shuffle'
    ? shuffleOrder(queue, queue[startIndex]?.id ?? null)
    : queue.map(t => t.id)
  return {
    queue, index: startIndex, repeat: s.repeat, order,
    event: { type: 'started', queue, index: startIndex },
  }
}

/** 仅复用与当前队列完全匹配的随机顺序。旧存档没有顺序时，从当前歌曲重新洗牌。 */
export function restoreShuffleOrder(queue: LocalTrack[], currentId: string | null, saved: string[] | null): string[] {
  const ids = new Set(queue.map(t => t.id))
  if (Array.isArray(saved) && saved.length === queue.length && saved.every(id => ids.delete(id))) return saved
  return shuffleOrder(queue, currentId)
}

/** 手动切歌与曲终预加载必须沿同一份随机顺序回绕。 */
export function nextIndex(s: QueueState, _auto: boolean): number | null {
  const n = s.queue.length
  if (n === 0) return null
  if (s.repeat === 'shuffle') {
    if (n === 1) return 0
    const cur = s.queue[s.index]?.id ?? null
    const pos = cur ? s.order.indexOf(cur) : -1
    if (pos === -1) return null
    if (pos === n - 1) return indexOfId(s, s.order[0])
    return indexOfId(s, s.order[pos + 1])
  }
  if (s.index >= n - 1) {
    /*
     * 最后一首放完回到第一首（列表循环）。
     *
     * 以前这里对 `sequence` 返回 null 表示「播完就停」，但界面上这个状态的图标
     * 一直是「列表循环」（IconRepeatAll）——图标说不循环、实际却停了，用户只会
     * 觉得「播完最后一首就停了，是个 bug」。现在三个模式语义写死：列表循环 /
     * 单曲循环 / 随机，都循环。要「一遍过」等以后真的加第四档再说。
     */
    return 0
  }
  return s.index + 1
}

export function prevIndex(s: QueueState): number | null {
  const n = s.queue.length
  if (n === 0) return null
  if (s.repeat === 'shuffle') {
    const cur = s.queue[s.index]?.id ?? null
    const pos = cur ? s.order.indexOf(cur) : -1
    if (pos <= 0) return indexOfId(s, s.order[n - 1])
    return indexOfId(s, s.order[pos - 1])
  }
  if (s.index <= 0) return n - 1
  return s.index - 1
}

function indexOfId(s: QueueState, id: string): number {
  return s.queue.findIndex(t => t.id === id)
}

/** 用户手动切歌（下一首按钮）：即使顺序模式到尾也回绕 */
export function skipNext(s: QueueState): QueueState & { event: PlayerEvent } | null {
  const i = nextIndex(s, false)
  if (i == null || i < 0) return null
  return { ...s, index: i, event: { type: 'track-changed', queue: s.queue, index: i } }
}

export function skipPrev(s: QueueState): QueueState & { event: PlayerEvent } | null {
  const i = prevIndex(s)
  if (i == null || i < 0) return null
  return { ...s, index: i, event: { type: 'track-changed', queue: s.queue, index: i } }
}

/** 自动推进（曲终）：单曲循环由播放器层处理，这里只处理跨曲 */
export function advance(s: QueueState): QueueState & { event: PlayerEvent } | null {
  /*
   * 单曲循环只影响「这一首自然播完」，不影响手动下一首（那走 skipNext）。
   *
   * 以前这里压根不看 repeat：UI 上图标已经切到「单曲循环」了，歌一放完还是
   * 往下走一首——用户看到的就是「显示单曲播放，为什么会切到下一首」。
   * 返回同 index 是刻意的：调用方拿到结果后照样重新 startLoad 一遍，
   * index 不变，队列状态也不用动。
   */
  if (s.repeat === 'one') {
    return { ...s, event: { type: 'track-changed', queue: s.queue, index: s.index } }
  }
  const i = nextIndex(s, true)
  if (i == null) return null
  return { ...s, index: i, event: { type: 'track-changed', queue: s.queue, index: i } }
}

/** 按实际曲终顺序预告。随机模式沿用已有顺序，单曲循环允许重复填充。 */
export function upcomingTracks(s: QueueState, limit: number) {
  const plan: { index: number; track: LocalTrack }[] = []
  if (!currentTrack(s)) return plan
  const seen = new Set<number>()
  let cursor = s
  while (plan.length < limit) {
    const next = advance(cursor)
    if (!next || (s.repeat !== 'one' && seen.has(next.index))) break
    const track = currentTrack(next)
    if (!track) break
    plan.push({ index: next.index, track })
    seen.add(next.index)
    cursor = next
  }
  return plan
}

/** 切换循环模式；进入 shuffle 时重建随机顺序 */
export function cycleRepeat(s: QueueState): QueueState & { event: PlayerEvent } {
  const next: RepeatMode =
    s.repeat === 'sequence' ? 'one' : s.repeat === 'one' ? 'shuffle' : 'sequence'
  if (next === 'shuffle') {
    const order = shuffleOrder(s.queue, currentTrack(s)?.id ?? null)
    return { ...s, repeat: next, order, event: { type: 'shuffle-on', queue: s.queue, index: s.index } }
  }
  return {
    ...s, repeat: next,
    event: s.repeat === 'shuffle'
      ? { type: 'shuffle-off', queue: s.queue, index: s.index }
      : { type: 'queue-changed', queue: s.queue, index: s.index },
  }
}

/** 就地重排（拖拽排序 / Alt+↑↓）：返回新数组，不依赖下标持久化 */
export function reorderQueue(s: QueueState, from: number, to: number): QueueState {
  if (from === to || from < 0 || to < 0 || from >= s.queue.length || to >= s.queue.length) return s
  const next = s.queue.slice()
  const [item] = next.splice(from, 1)
  next.splice(to, 0, item)
  const cur = currentTrack(s)
  // 队列重排后随机顺序同步按 id 重映射（顺序即真相，不依赖下标）
  const order = s.order.length
    ? next.map(t => t.id).sort((a, b) => {
        const oa = s.order.indexOf(a); const ob = s.order.indexOf(b)
        return (oa === -1 ? Infinity : oa) - (ob === -1 ? Infinity : ob)
      })
    : []
  return {
    ...s,
    queue: next,
    index: cur ? next.findIndex(t => t.id === cur.id) : s.index,
    order,
  }
}

/** 移除队列中的一首；若移除的是当前曲，指针后移（不中断已播放音频，由平台层决定） */
export function removeFromQueue(s: QueueState, trackId: string): QueueState {
  const idx = s.queue.findIndex(t => t.id === trackId)
  if (idx === -1) return s
  const next = s.queue.filter(t => t.id !== trackId)
  let index = s.index
  if (idx < s.index) index--
  else if (idx === s.index) index = Math.min(idx, next.length - 1)
  return {
    queue: next,
    index,
    repeat: s.repeat,
    order: s.order.filter(id => id !== trackId),
  }
}

export function clearQueue(s: QueueState): QueueState {
  return { ...initialQueueState, repeat: s.repeat }
}

/** 曲目加入队列尾部/下一首播放 */
export function enqueue(s: QueueState, track: LocalTrack, position: 'end' | 'next'): QueueState {
  const exists = s.queue.some(t => t.id === track.id)

  /*
   * 已经在队列里的歌点「下一首播放」= **把它挪到当前曲后面**。
   *
   * 以前这里对已存在的曲目直接原样返回（去重思路），于是「下一首播放」在
   * 已经入过队的歌上完全没反应——用户点了按钮，下一首还是原来那首，
   * 看起来就是「这个按钮坏了」。去重仍然要，但只对「加入队列（尾部）」成立。
   */
  if (exists) {
    if (position !== 'next') return s
    const curId = s.queue[s.index]?.id ?? null
    /* 正在播的这一首没有「下一首」可言 */
    if (track.id === curId) return s
    const rest = s.queue.filter(t => t.id !== track.id)
    const curAt = curId ? rest.findIndex(t => t.id === curId) : -1
    const at = curAt >= 0 ? curAt + 1 : rest.length
    const queue = [...rest.slice(0, at), track, ...rest.slice(at)]
    const index = curId ? Math.max(0, queue.findIndex(t => t.id === curId)) : s.index
    /* 随机模式：顺序表按 id 同步挪一次，别把这首歌甩到随机序的尾巴上 */
    let order: string[]
    if (s.repeat === 'shuffle') {
      const o = s.order.filter(id => id !== track.id)
      const oAt = curId ? o.indexOf(curId) : -1
      order = oAt >= 0 ? [...o.slice(0, oAt + 1), track.id, ...o.slice(oAt + 1)] : [...o, track.id]
      if (order.length !== queue.length) order = queue.map(t => t.id)
    } else {
      order = queue.map(t => t.id)
    }
    return { ...s, queue, index, order }
  }

  const queue = position === 'end'
    ? [...s.queue, track]
    : [...s.queue.slice(0, s.index + 1), track, ...s.queue.slice(s.index + 1)]
  const order = s.repeat !== 'shuffle' ? queue.map(t => t.id) : [...s.order]
  if (s.repeat === 'shuffle') {
    const at = position === 'next' ? order.indexOf(s.queue[s.index]?.id) : -1
    order.splice(at < 0 ? order.length : at + 1, 0, track.id)
  }
  return { ...s, queue, order: order.length === queue.length ? order : queue.map(t => t.id) }
}

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

export function fmtTime(sec: number): string {
  if (!isFinite(sec) || sec < 0) sec = 0
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return m + ':' + (s < 10 ? '0' : '') + s
}

/** 用文件路径生成稳定 id（djb2 变体，跨平台一致，无需 crypto） */
export function trackIdFromPath(path: string): string {
  let h = 5381
  for (let i = 0; i < path.length; i++) {
    h = ((h << 5) + h + path.charCodeAt(i)) | 0
  }
  return 't' + (h >>> 0).toString(36) + '_' + path.length
}
