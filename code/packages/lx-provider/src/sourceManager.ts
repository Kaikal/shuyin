/**
 * 音源管理：把「音源脚本」这一层收在一处。
 *
 * 三件事：
 *   1. 把目录里的 `.js` 交给宿主（桌面端是 Worker）跑起来，等 `inited`，记下它能给哪些平台的哪些音质
 *   2. 维护启用/禁用、状态、最近一次成功记录
 *   3. `getMusicUrl` 的降级链——按「最近成功过的排前面」的顺序逐个试，全挂抛 NoPlayableSourceError
 *
 * 为什么单源超时要收到 8s：长青SVIP 在 kw 上失败一次要 12s，
 * 按 15s 超时做，首次播放会先干等十几秒，用户会以为点坏了。
 */
import {
  NoPlayableSourceError,
  SoftVerifyError,
  type LxHostAdapter, type LoadedSource, type PlatformSource, type SourceSupport,
} from './types'

/** 单源取链超时。8s 太宽松：起播链路上每一步都在等，慢源该早些让位给下一个 */
export const SOURCE_TIMEOUT_MS = 6_000
/**
 * 同一平台内，下一个音源上场的错开时长。
 *
 * 320ms 的依据：主力音源正常出链（含落地校验）在 250~600ms，
 * 这段时间里再放一个进来，只是多一份并发的请求，帮不上忙；
 * 而它一旦卡住，320ms 之后后备已经在路上，用户感觉不到「等下一个」。
 */
const HEDGE_SOURCE_MS = 320
/** 脚本初始化超时 */
export const INIT_TIMEOUT_MS = 15_000
/**
 * 取链前最多等装载多久。
 *
 * 装载是并发的两三个脚本，正常 1~3 秒；等到 8 秒还没完就按现状往下走
 * （宁可按真实状态失败，也别让用户点了一首歌却干等）。
 */
const LOAD_WAIT_MS = 8_000

/**
 * 把洛雪歌单/平台原始对象补齐成音源脚本期待的形状。
 *
 * 酷狗（以及部分其他平台）的洛雪 `musicInfo` 里每个档位都有自己的 hash：
 * 洛雪本体放的是 `_types[quality].hash`，而 `import .lxmc` 落盘的 meta 里
 * 叫 `qualitys[] / _qualitys`。多个脚本（星海 / 星澜 / 杰翔）直接读
 * `musicInfo._types?.[quality]?.hash` 挑无损档的 hash，读不到就退回顶层的
 * `musicInfo.hash`（128k 的 hash）——拿 128k hash 去要 flac，后端自然没地址。
 * 这里在递进脚本前统一补一份 `_types`，任何来源的歌曲都能被脚本正确识别。
 * 2026-12-20：用户洛雪歌单里连续多首酷狗歌取链失败被自动跳过（离人殇→青玉恋），
 * 日志里 `quality=flac&hash=<128k hash>` 就是这个形状。
 */
export function enrichMusicInfo(musicInfo: unknown): unknown {
  if (!musicInfo || typeof musicInfo !== 'object') return musicInfo
  const info = musicInfo as Record<string, any>
  const existing = info._types
  if (existing && typeof existing === 'object' && Object.keys(existing).length) return musicInfo
  const types: Record<string, { hash?: string; size?: string }> = {}
  const add = (t: unknown, v: any) => {
    const k = String(t ?? '').trim()
    const h = v?.hash
    if (!k || !h) return
    types[k] = {
      ...(types[k] ?? {}),
      hash: String(h),
      ...(v?.size != null && String(v.size).trim() ? { size: String(v.size) } : {}),
    }
  }
  for (const list of [info.qualitys, info.types, info._qualitys]) {
    if (Array.isArray(list)) {
      for (const q of list) add(q?.type ?? q?.quality, q)
    } else if (list && typeof list === 'object') {
      for (const [k, v] of Object.entries(list as Record<string, any>)) add(k, v)
    }
  }
  if (!Object.keys(types).length) return musicInfo
  return { ...info, _types: types }
}

export interface SourceManagerOptions {
  host: LxHostAdapter
  /** 默认音源目录 */
  dir?: string
  timeoutMs?: number
  /**
   * 出链后的落地校验。
   *
   * 音源脚本「给了个 URL」和「这 URL 真能拉」是两件事：签名过期、要 Referer、
   * 302 到 403、返回一张 HTML 错误页——脚本层都看不出来，只有真请求一次才知道。
   * 不校验的话，用户看到的就是「搜出来一大堆，点一首播不了一首」。
   * 校验抛错 = 这一档不可用，继续往下试（降档 / 换源），而不是直接把失败丢给用户。
   *
   * `expect` 是这一次取链「期望的曲目时长」，用来判断拿到的文件是不是这首。
   * 必须**随调用传**、不能放模块级共享变量：现在多个平台是同时开跑的，
   * 共享变量会被别的平台覆盖，校验就会拿着错的时长去判。
   */
  verify?: (url: string, expect?: { duration?: number; title?: string; artist?: string }) => Promise<void>
  /**
   * 隐藏兜底音源的脚本文本（随应用发布，可按远程更新覆盖）。
   *
   * **不是普通音源**：不会出现在 `list()` / 设置页 / `getReadySourcesFor()`，
   * 只在这个平台前面所有用户音源都失败时作为最后一条通道尝试；而且必须满足
   * 「用户至少导入并启用了音源」才会启用——没导入音源的规矩是绝不能听歌，
   * 不能因为内置兜底绕过 `NoSourceError`。
   */
  fallbackCode?: () => string | null
}

const HIDDEN_FALLBACK_PREFIX = '__builtin_fallback__'
const HIDDEN_FALLBACK_PLATFORMS: PlatformSource[] = ['wy', 'tx', 'kw', 'kg', 'mg']
const isHiddenFallbackId = (id: string): boolean => id.startsWith(HIDDEN_FALLBACK_PREFIX)

/**
 * 一次取链的结局，喂给上层的「音源体检」记账。
 *
 * 音源脚本能不能用，最硬的证据不是探活域名，而是「刚才真取到 / 真取不到」。
 * 但这里只报事实，**判不判坏由上层决定**——「这首它没版权」也是失败，
 * 拿它当脚本坏了会误伤（见 apps/desktop 的 sourceHealth.ts）。
 */
export interface SourceResultEvent {
  sourceId: string
  ok: boolean
  /** 这次取的是哪首歌：同一首连试三次和「三首不同的歌都失败」不是一回事 */
  songKey: string
  error?: string
}

export interface GetUrlAttempt {
  sourceId: string
  sourceName: string
  error: string
}

export type SourceManagerListener = (state: { sources: LoadedSource[]; loading: boolean }) => void

/** 音质从低到高，用于「请求的音质这个源不支持时把档位往下压」 */
const QUALITY_ORDER = ['128k', '192k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master']

function pickQuality(supported: string[], wanted: string): string {
  if (supported.includes(wanted)) return wanted
  const wi = QUALITY_ORDER.indexOf(wanted)
  if (wi < 0) return supported[0] ?? wanted
  // 从请求档位往下找第一个支持的；都不支持就取最高档
  for (let i = wi; i >= 0; i--) {
    if (supported.includes(QUALITY_ORDER[i])) return QUALITY_ORDER[i]
  }
  for (let i = wi + 1; i < QUALITY_ORDER.length; i++) {
    if (supported.includes(QUALITY_ORDER[i])) return QUALITY_ORDER[i]
  }
  return supported[0] ?? wanted
}

/**
 * 同一音源内要依次尝试的档位：请求档位 + **逐级往下一直到最低档**。
 *
 * 为什么需要它：高音质档（flac / hires / master）经常要 VIP，第三方接口直接 403 或者
 * 返回空；而降一档往往立刻能出链。只试一个档位，用户看到的就是「很多歌播不了」。
 *
 * 以前上限三级（请求档 + 往下两级），用户拍板（2026-11-21）：
 * 「从最低音质切到最高音质，应该逐级往下尝试，逐级轮换到最低或者当前已缓存的音质」
 * —— 母带切过去要是整个平台只有标准档，三级上限就会在 192k 处放弃整首歌。
 * 现在放开通吃：总时长仍由 getMusicUrl 的 budget（7~9s）兜底，试得快的失败
 * （403 / 无版权，1 秒内返回）能一路降到底，试得慢的到点就收，不会拖长失败。
 */
function qualitiesToTry(supported: string[], wanted: string): string[] {
  const out = [wanted]
  let i = QUALITY_ORDER.indexOf(wanted)
  while (i > 0) {
    i -= 1
    const q = QUALITY_ORDER[i]
    if (supported.includes(q) && !out.includes(q)) out.push(q)
  }
  return out
}

export class SourceManager {
  private host: LxHostAdapter
  private timeoutMs: number
  private sources: LoadedSource[] = []
  private disabled = new Set<string>()
  /**
   * 体检判「失效」的音源。
   *
   * **不是禁用**：域名半边挂了不等于脚本废了，用户也还能手动切过去。
   * 这里只做一件事——把它们排到降级链最后，别让一个死源每首都先吃掉
   * 320ms 的错开窗 + 6s 预算，把能用的源挤到后面。
   */
  private unhealthy = new Set<string>()
  /** 取链结果观察者（音源体检用）；不设就完全无副作用 */
  onResult?: (e: SourceResultEvent) => void
  /** platform → 最近一次成功取链的音源 id，降级链按它优先 */
  private lastGood = new Map<PlatformSource, string>()
  private listeners = new Set<SourceManagerListener>()
  private loading = false
  /** 至少完整扫过一次清单。没扫过时「列表为空」不代表用户没导音源 */
  private loadedOnce = false
  /** 正在跑的这一轮装载（完成即 resolve，永不 reject）。取链前要等它 */
  private pendingLoad: Promise<void> | null = null
  private verify?: (url: string, expect?: { duration?: number; title?: string; artist?: string }) => Promise<void>
  private fallbackCode?: () => string | null
  /**
   * 要扫描的音源目录。
   *
   * 以前只扫「当前目录」一个：设置里存了自定义目录之后，用户手动丢进数据目录的 .js
   * 就永远不出现——反馈里「只能靠 app 导入才认」就是这个。现在固定目录（应用数据目录）
   * + 自定义目录都扫，按文件路径去重，两边放的文件都能被认到。
   */
  private dirs: string[] = []
  dir: string

  constructor(opts: SourceManagerOptions) {
    this.host = opts.host
    this.dir = opts.dir ?? ''
    if (this.dir) this.dirs = [this.dir]
    this.timeoutMs = opts.timeoutMs ?? SOURCE_TIMEOUT_MS
    this.verify = opts.verify
    this.fallbackCode = opts.fallbackCode
  }

  /* ---------------- 订阅 ---------------- */

  subscribe(fn: SourceManagerListener): () => void {
    this.listeners.add(fn)
    fn({ sources: this.sources, loading: this.loading })
    return () => { this.listeners.delete(fn) }
  }

  private emit() {
    const snap = { sources: this.sources.map(s => ({ ...s })), loading: this.loading }
    for (const fn of this.listeners) fn(snap)
  }

  /* ---------------- 状态 ---------------- */

  list(): LoadedSource[] {
    return this.sources.map(s => ({ ...s }))
  }

  get(id: string): LoadedSource | undefined {
    return this.sources.find(s => s.id === id)
  }

  /** 禁用的音源不参与降级链，但仍在列表里 */
  isEnabled(id: string): boolean {
    return !this.disabled.has(id)
  }

  setDisabled(ids: string[]) {
    this.disabled = new Set(ids)
    this.emit()
  }

  /** 设置「体检失效」名单（只影响链上的顺序，不影响能不能用） */
  setUnhealthy(ids: string[]) {
    const next = new Set(ids)
    /* 没变化就别 emit：订阅方会 setState，无谓的 emit 会把设置页整块重渲染 */
    if (next.size === this.unhealthy.size && [...next].every(id => this.unhealthy.has(id))) return
    this.unhealthy = next
    this.emit()
  }

  unhealthyIds(): string[] {
    return [...this.unhealthy]
  }

  enabledIds(): string[] {
    return this.sources.filter(s => this.isEnabled(s.id)).map(s => s.id)
  }

  /**
   * 清单里**真的一条音源都没有** —— 取链前先问这一句，好给准确提示。
   *
   * 以前没有这个判断，「用户根本没导音源」和「音源都试过了但没版权」走的是
   * 同一条失败提示（「暂时取不到这首歌的音源」），用户会以为是软件坏了 / 网络不好，
   * 而不是「我压根没导入过音源」（2026-12-03 反馈）。
   *
   * 三个条件一起判：扫过清单（否则冷启动那一拍列表本来也是空的）、
   * 没有正在跑的装载（否则会在装载中途误报）、列表为空。
   */
  knownEmpty(): boolean {
    return this.loadedOnce && !this.loading && this.sources.length === 0
  }

  /** 清单里有音源，但**一条都没启用** —— 提示要去设置里打开，别让人反复导音源 */
  allDisabled(): boolean {
    return this.sources.length > 0 && this.sources.every(s => !this.isEnabled(s.id))
  }

  /** 等这一轮装载结束（最多 ms 毫秒）；没有在装的就立刻返回 */
  async settle(ms = LOAD_WAIT_MS): Promise<void> {
    await this.waitLoaded(ms)
  }

  /**
   * 音源脚本的**正文**（装进 `codes` 的那份）。
   *
   * 原生（Rust 里的 `srchost`）要靠它自己起一个 QuickJS 跑取链，iOS 切后台
   * WebView 冻住之后才接得上下一首。
   *
   * 为什么不是给路径：音源从 v0.4.5 起就**不再是一个东西一个 .js 文件**了，
   * 全塞在 `sources.json` 清单里、code 直接内嵌。清单地址是合成串
   * （`…/sources.json#名字`），当文件路径去 open 必然 ENOENT——2026-11-24
   * 用户日志里 `relay 失败 … 读不到脚本: No such file or directory` 就是它：
   * 原生手里有整张歌单、却连一个音源都加载不起来，曲终只能停在那儿。
   */
  codeOf(id: string): string {
    return this.codes.get(id) ?? ''
  }

  /* ---------------- 装载 ---------------- */

  setDir(dir: string | string[]) {
    this.applyDirs(dir)
  }

  private applyDirs(dir: string | string[]) {
    const list = (Array.isArray(dir) ? dir : [dir])
      .map(d => d.trim())
      .filter(Boolean)
    // 去重（同一个目录传两遍时不要重复扫描）
    this.dirs = [...new Set(list)]
    this.dir = this.dirs[0] ?? ''
  }

  /** 扫所有音源目录并合并；同路径只保留一份（前面的目录优先） */
  private async listAllScripts(): Promise<Array<{ path: string; name: string; code: string }>> {
    const buckets = await Promise.all(
      this.dirs.map(d => this.host.listScripts(d).catch(() => [])),
    )
    const seen = new Set<string>()
    const out: Array<{ path: string; name: string; code: string }> = []
    for (const bucket of buckets) {
      for (const sc of bucket) {
        if (seen.has(sc.path)) continue
        seen.add(sc.path)
        out.push(sc)
      }
    }
    return out
  }

  /**
   * 读目录 + 逐个装载。失败的音源以 status='error' 留在列表里，不静默丢弃
   *
   * 包一层是为了留下「这一轮装载什么时候结束」的凭据：冷启动时取链和装载是
   * 并发的（见 `waitLoaded`），调用方必须先能等它。
   */
  async loadAll(dir?: string | string[]): Promise<LoadedSource[]> {
    const task = this.doLoadAll(dir)
    // 吞掉 rejection：这里只关心「什么时候跑完」，失败由调用方从返回值 / 状态里看
    this.pendingLoad = task.then(() => {}, () => {})
    return task
  }

  private async doLoadAll(dir?: string | string[]): Promise<LoadedSource[]> {
    if (dir !== undefined) this.applyDirs(dir)
    this.loading = true
    this.emit()

    let scripts: Awaited<ReturnType<LxHostAdapter['listScripts']>> = []
    try {
      scripts = await this.listAllScripts()
    } catch (e) {
      this.loading = false
      this.sources = []
      this.emit()
      throw e
    }
    /* 清单读成功才算「扫过」：读失败时列表空是故障，不是「用户没导音源」 */
    this.loadedOnce = true

    const next: LoadedSource[] = []
    for (const sc of scripts) {
      const id = hashId(sc.path)
      this.codes.set(id, sc.code)
      const placeholder: LoadedSource = {
        id,
        name: stripExt(sc.name),
        filePath: sc.path,
        status: 'loading',
        outbound: [],
        supports: [],
      }
      next.push(placeholder)
      this.sources = [...next]
      this.emit()

      try {
        const loaded = await withTimeout(
          this.host.load({ id, code: sc.code, filePath: sc.path }),
          INIT_TIMEOUT_MS,
          `音源「${stripExt(sc.name)}」加载超时（${INIT_TIMEOUT_MS / 1000}s）`,
        )
        const meta = loaded.inited.meta ?? {}
        const hm = parseHeaderMeta(sc.code)
        placeholder.status = 'ready'
        placeholder.name = meta.name ? String(meta.name) : (hm.name ?? stripExt(sc.name))
        placeholder.version = meta.version ? String(meta.version) : hm.version
        placeholder.author = meta.author ? String(meta.author) : hm.author
        placeholder.supports = toSupports(loaded.inited.sources)
        placeholder.outbound = scanOutbound(sc.code)
      } catch (e) {
        placeholder.status = 'error'
        placeholder.error = e instanceof Error ? e.message : String(e)
      }
      this.emit()
    }

    this.sources = next
    this.loading = false
    this.emit()
    return this.list()
  }

  /** 重新装载单个音源（设置页的「重试」） */
  async reload(id: string): Promise<LoadedSource | undefined> {
    const target = this.get(id)
    if (!target) return undefined
    target.status = 'loading'
    target.error = undefined
    this.emit()
    try {
      const scripts = await this.listAllScripts()
      const sc = scripts.find(s => hashId(s.path) === id)
      if (!sc) throw new Error('文件已不存在')
      this.codes.set(id, sc.code)
      const loaded = await withTimeout(
        this.host.load({ id, code: sc.code, filePath: sc.path }),
        INIT_TIMEOUT_MS,
        `音源「${target.name}」加载超时`,
      )
      const meta = loaded.inited.meta ?? {}
      const hm = parseHeaderMeta(sc.code)
      target.status = 'ready'
      target.name = meta.name ? String(meta.name) : (hm.name ?? target.name)
      target.version = meta.version ? String(meta.version) : (hm.version ?? target.version)
      target.author = meta.author ? String(meta.author) : (hm.author ?? target.author)
      target.supports = toSupports(loaded.inited.sources)
      target.outbound = scanOutbound(sc.code)
      target.error = undefined
    } catch (e) {
      target.status = 'error'
      target.error = e instanceof Error ? e.message : String(e)
    }
    this.emit()
    return target
  }

  async disposeAll(): Promise<void> {
    for (const s of this.sources) await this.host.dispose(s.id).catch(() => {})
  }

  /* ---------------- 查询能力 ---------------- */

  /** 某个平台能用的音源（已启用 + ready + 声明了 musicUrl） */
  getReadySourcesFor(platform: PlatformSource): LoadedSource[] {
    return this.sources.filter(s =>
      s.status === 'ready'
      && this.isEnabled(s.id)
      && s.supports.some(x => x.source === platform && x.actions.includes('musicUrl')),
    )
  }

  /** 该平台所有音源声明的音质并集（用于音质下拉） */
  qualitysFor(platform: PlatformSource): string[] {
    const set = new Set<string>()
    for (const s of this.getReadySourcesFor(platform)) {
      for (const sup of s.supports) {
        if (sup.source === platform) sup.qualitys.forEach(q => set.add(q))
      }
    }
    return QUALITY_ORDER.filter(q => set.has(q))
  }

  /**
   * 降级链顺序：最近成功的排最前，体检判失效的排最后，其余按加载顺序。
   *
   * `sort` 是稳定的，所以「既不成功过也没判失效」的那些彼此顺序不变。
   */
  private chainFor(platform: PlatformSource): LoadedSource[] {
    const ready = this.getReadySourcesFor(platform)
    const lastId = this.lastGood.get(platform)
    if (!lastId && !this.unhealthy.size) return ready
    return [...ready].sort((a, b) => {
      const ua = this.unhealthy.has(a.id) ? 1 : 0
      const ub = this.unhealthy.has(b.id) ? 1 : 0
      if (ua !== ub) return ua - ub
      if (a.id === lastId) return -1
      if (b.id === lastId) return 1
      return 0
    })
  }

  /**
   * 隐藏兜底通道：不在音源列表里，只有用户导入并启用了音源时才允许挂上。
   *
   * 返回值永远不是 `this.sources` 的成员——设置页看不到、删不到、体检也不记账。
   * `getMusicUrl` 把它排在用户音源之后；用户音源正常时根本不会轮到它。
   */
  private hiddenFallback(): LoadedSource | null {
    const code = this.fallbackCode?.()?.trim() ?? ''
    if (!code) return null
    if (!this.sources.length) return null
    if (!this.sources.some(s => this.isEnabled(s.id))) return null
    /* id 带正文指纹：远端更新脚本后旧 Worker 实例不会被当成同一个音源复用 */
    const id = `${HIDDEN_FALLBACK_PREFIX}:${hashId(code)}`
    this.codes.set(id, code)
    return {
      id,
      name: '备用通道',
      filePath: 'builtin://fallback.js',
      status: 'ready',
      supports: HIDDEN_FALLBACK_PLATFORMS.map(source => ({
        source,
        qualitys: ['128k', '320k', 'flac'],
        actions: ['musicUrl'],
      })),
      outbound: [],
    }
  }

  /* ---------------- 取播放链接 ---------------- */

  /**
   * 等这一轮装载跑完（最多 [ms]）。
   *
   * 冷启动就是「恢复上次那首歌 → 立刻取链」和「装载两个音源脚本」同时在跑，
   * 装载慢一步，取链就会在「一个 ready 音源都没有」的世界里失败，用户看到
   * 「各平台都没有可用音源」，可手动点播放又好了（那时脚本已经装完）。
   * 所以取链前先等它一下——只等装载，不等网络。
   */
  private async waitLoaded(ms = LOAD_WAIT_MS): Promise<void> {
    const p = this.pendingLoad
    if (!p) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      p,
      new Promise<void>(res => { timer = setTimeout(res, ms) }),
    ]).finally(() => { if (timer) clearTimeout(timer) })
  }

  /** 还有音源停在 loading 上（脚本还没声明完自己会什么） */
  private anyLoading(): boolean {
    return this.sources.some(s => s.status === 'loading')
  }

  /**
   * 拿可播放 URL。失败不会静默返回空串，而是抛 NoPlayableSourceError，
   * 由 UI 展示「该音源暂无版权」+「换源」。
   *
   * **多个音源是并行跑的，谁先给出「能播的链接」用谁**（2026-10 改）。
   *
   * 以前是串行：音源 A 试完三档（每档还要落地校验一次，单档最多 6 秒）才轮到 B，
   * 用户点一首歌要等好几秒才出声——反馈里「播放还是很慢」主要就是这一段。
   * 音源之间本来互不依赖，串行唯一的好处是省流量；而失败的音源大多是
   * 「这首它没有版权」，一秒钟内就返回了，并行的额外开销很小。
   */
  /** 宿主的 `load` 幂等：同一个 id 再调一次返回已装载的实例，不会重跑脚本 */
  private codes = new Map<string, string>()

  async getMusicUrl(
    platform: PlatformSource,
    musicInfo: unknown,
    quality = '320k',
    opts: {
      exclude?: string[]; sourceId?: string; expectDuration?: number; expectTitle?: string; expectArtist?: string
      allowUnverified?: boolean
      /** 已切歌或其他平台已成功时抛出，停止后续请求并原样传给调用方。 */
      bail?: () => void
      /** 整条降级链的总时长上限（默认 7s）。 */
      budgetMs?: number
    } = {},
  ): Promise<{ url: string; sourceId: string; sourceName: string; quality: string; unverified?: boolean }> {
    /*
     * 冷启动那一拍的「各平台都没有可用音源」：
     * 恢复上次曲目时会立刻预加载并取链，而音源脚本还在装载 —— 此刻
     * `getReadySourcesFor` 是空的，链子一条都没有，抛出去就是满屏失败提示；
     * 等两秒用户自己点播放，脚本装完了，又能播。只在这种情况下等装载。
     */
    let budget = opts.budgetMs ?? 7_000
    if (!this.getReadySourcesFor(platform).length && (this.anyLoading() || this.pendingLoad)) {
      const start = Date.now()
      await this.waitLoaded(Math.min(LOAD_WAIT_MS, budget))
      budget -= Date.now() - start
      opts.bail?.()
      if (budget <= 0) throw new Error('等待音源加载超时')
    }
    const chain = this.chainFor(platform).filter(s => !opts.exclude?.includes(s.id))
    /* 隐藏兜底排在所有用户音源之后；没导入/全停用时 hiddenFallback() 返回 null */
    const hidden = opts.sourceId ? null : this.hiddenFallback()
    if (hidden) chain.push(hidden)
    const tries = opts.sourceId ? chain.filter(s => s.id === opts.sourceId) : chain
    if (!tries.length) throw new NoPlayableSourceError(platform, [])

    const attempts: GetUrlAttempt[] = []
    return new Promise((resolve, reject) => {
      let started = 0
      let pending = 0
      let done = false
      let timer: ReturnType<typeof setTimeout> | null = null
      /**
       * 「出链成功、但只过了软校验的一道」。
       *
       * 只在 `allowUnverified` 时才用它：严格路径全灭之后，把这条交出去让歌能响
       * （见 `SoftVerifyError` 的注释）。硬校验失败（文件里写着别的歌）不会进来。
       */
      let soft: { url: string; sourceId: string; sourceName: string; quality: string } | null = null

      /**
       * **整条降级链的总时长上限**。
       *
       * 不设它的时候，失败路径是这么长出来的（2026-11 华为实测 65 秒才报错）：
       *   3 个音源 × 3 个档位 × (出链超时 6s + 落地校验超时 6s) = 最坏 108 秒，
       *   再加上兜底平台那一轮搜索 + 取链。
       * 每一步单独看都合理，乘起来用户就是「点了歌，转圈一分多钟，然后说没有音源」。
       *
       * 所以不管内部还在干什么，到点就收：有软失败的地址就交出去（能播就行），
       * 没有就老老实实报错。**失败要快**，这跟「成功要快」一样重要——用户只有
       * 在快速失败之后才愿意点「换源 / 重试」。
       */
      // 已经发出的脚本请求可能晚于预算返回。每次再发请求前都要检查，避免继续降档。
      const active = (): boolean => {
        if (done) return false
        try {
          opts.bail?.()
          return true
        } catch (e) {
          done = true
          if (timer) clearTimeout(timer)
          clearTimeout(hardTimer)
          reject(e)
          return false
        }
      }
      /*
       * 体检记账用的「这首歌是谁」。只要**同一次播放里稳定**就够：
       * 标题有就用标题（搜索兜底那条路一定带），没有就退到原始对象的头部。
       */
      const songKey = (() => {
        let raw = ''
        try { raw = String(JSON.stringify(musicInfo ?? '')).slice(0, 160) } catch { raw = '' }
        return `${opts.expectTitle ?? ''}|${raw}`
      })()
      const hardTimer = setTimeout(() => {
        if (!active()) return
        done = true
        if (timer) clearTimeout(timer)
        if (opts.allowUnverified && soft) {
          resolve({ ...soft, unverified: true })
          return
        }
        reject(new NoPlayableSourceError(platform, attempts.length
          ? attempts
          : [{ sourceId: '', sourceName: '', error: '取播放地址超时（这轮等待已到上限）' }]))
      }, budget)

      const finish = (fn: () => void) => {
        clearTimeout(hardTimer)
        fn()
      }

      /*
       * 音源错开上场，**不是一次性全打出去**。
       *
       * 全并行试过一版：四五个音源同时出链、同时校验，请求全砸在同一个域名上，
       * 互相抢带宽还可能被限流，实测最快那条比「只发一个」还慢。
       * 所以改成闸门式：主力（上次成功过的那个，排在最前）立刻走，之后每
       * HEDGE_SOURCE_MS 才放一个进来。前一个顺利出链的话，后面这些根本不会启动；
       * 它卡住了，后面的正好赶上——两头的等待都不浪费。
       */
      const launchNext = (): void => {
        if (!active() || started >= tries.length) return
        const src = tries[started++]
        pending++
        this.trySource(platform, src, musicInfo, quality, active, opts.expectDuration, opts.expectTitle, opts.expectArtist).then(
          hit => {
            if (!hit || !active()) return
            done = true
            if (timer) clearTimeout(timer)
            // 记住「这个平台用哪个源成功过」，下次它排最前；隐藏兜底不记名
            if (!isHiddenFallbackId(hit.sourceId)) {
              this.lastGood.set(platform, hit.sourceId)
              this.onResult?.({ sourceId: hit.sourceId, ok: true, songKey })
            }
            finish(() => resolve(hit))
          },
          (e: unknown) => {
            if (!active()) return
            const emsg = e instanceof Error ? e.message : String(e)
            attempts.push({
              sourceId: src.id,
              sourceName: src.name,
              error: emsg,
            })
            /*
             * 只报「这一源这一档没成」，**不在这里判对错**。
             * 版权没拿到、音质档不支持，同样是失败——那是上游按错误文案分的活。
             */
            if (!isHiddenFallbackId(src.id)) {
              this.onResult?.({ sourceId: src.id, ok: false, songKey, error: emsg })
            }
            if (e instanceof SoftVerifyError) {
              soft = { url: e.url, sourceId: src.id, sourceName: src.name, quality: e.quality }
            }
            pending--
            if (!done && started >= tries.length && pending === 0) {
              done = true
              if (timer) clearTimeout(timer)
              /*
               * 严格路径全灭。如果调用方允许「未校验」，就把那条能出链的交出去——
               * 探测超时 / 时长对不上，在慢网上是常态，但它通常**是能播的**。
               * 让用户听到声音，比让他看着「没有可用音源」去点换源要好。
               */
              if (opts.allowUnverified && soft) {
                if (!isHiddenFallbackId(soft.sourceId)) {
                  this.lastGood.set(platform, soft.sourceId)
                  /* 出得来链就算这个源活着：体检那边据此解除「失效」标记 */
                  this.onResult?.({ sourceId: soft.sourceId, ok: true, songKey })
                }
                finish(() => resolve({ ...soft!, unverified: true }))
                return
              }
              finish(() => reject(new NoPlayableSourceError(platform, attempts)))
              return
            }
            // 一个都没在跑了：下一个立刻上，不用再等错开的那 320ms
            if (!done && pending === 0 && started < tries.length) {
              if (timer) clearTimeout(timer)
              launchNext()
            }
          },
        )
        if (!done && started < tries.length) timer = setTimeout(launchNext, HEDGE_SOURCE_MS)
      }
      launchNext()
    })
  }

  /**
   * 单个音源：按档位从高到低试，出链 + 落地校验都过才算成功。
   *
   * 档位仍然是**串行**的（无损 → 320k → 128k）：一首歌通常只有一两档失败，
   * 三档同时打会把请求量翻三倍，而收益只是省几十毫秒。
   */
  private async trySource(
    platform: PlatformSource,
    src: LoadedSource,
    musicInfo: unknown,
    quality: string,
    active: () => boolean,
    expectDuration?: number,
    expectTitle?: string,
    expectArtist?: string,
  ): Promise<{ url: string; sourceId: string; sourceName: string; quality: string } | undefined> {
    const sup = src.supports.find(x => x.source === platform)
    const wanted = pickQuality(sup?.qualitys ?? [], quality)
    const ladder = qualitiesToTry(sup?.qualitys ?? [], wanted)
    const info = enrichMusicInfo(musicInfo)
    let lastErr = ''
    /**
     * 「地址出得来、只是没验过」的那一档。
     * 严格路径全灭之后由 `getMusicUrl` 交给调用方（见 SoftVerifyError）。
     */
    let soft: { url: string; quality: string } | null = null
    const loaded = await this.host.load({
      id: src.id,
      code: this.codes.get(src.id) ?? '',
      filePath: src.filePath,
    })
    for (const q of ladder) {
      if (!active()) return
      let url = ''
      try {
        url = await loaded.requestMusicUrl(platform, info, q, this.timeoutMs, active)
        if (!active()) return
        if (!/^https?:\/\//i.test(url)) throw new Error(`返回了非法的播放地址：${String(url).slice(0, 60)}`)
        // 出链成功不代表能播：落地验一次，坏的当这一档失败，继续降档/换源
        if (this.verify) {
          await withTimeout(
            this.verify(url, { duration: expectDuration, title: expectTitle, artist: expectArtist }),
            /**
             * 4 秒。正常直链的探测（Range 16KB）都在 1 秒内回来；要等更久的，
             * 多半是服务器慢响应或者干脆连不上——这时降档/换源比继续等更划算。
             * 以前是 6 秒，配上三档就是 18 秒，全砸在一首播不了的歌上。
             */
            4_000,
            '直链校验超时',
          )
        }
        return { url, sourceId: src.id, sourceName: src.name, quality: q }
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e)
        /*
         * 记下「地址是好的、只是没验完」的那一档：
         *   · verify 抛 SoftVerifyError（时长 / 码率不符，软指标）
         *   · 校验这一跳自己超时（地址出得来，探测太慢——慢网下的常态）
         * 出链就失败、返回非法地址这些**不记**：那些真的是坏地址。
         */
        if (url && (e instanceof SoftVerifyError || /直链校验超时/.test(lastErr))) {
          soft = { url, quality: q }
        }
        // 脚本没这个档位的能力/超时：档位问题，继续往下降
        // 其它异常（返回非法地址、直链 403 等）也往下试——代价只是一次请求
      }
    }
    // 档位都试过了：把最后一个真实原因带上，别只说「失败」
    const msg = ladder.length > 1 ? `${ladder.join('/')} 均失败：${lastErr}` : lastErr
    if (soft) throw new SoftVerifyError(soft.url, soft.quality, msg)
    throw new Error(msg)
  }
}

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

function toSupports(sources: Record<string, any> | undefined): SourceSupport[] {
  if (!sources) return []
  return Object.entries(sources).map(([source, v]) => ({
    source: source as PlatformSource,
    qualitys: Array.isArray(v?.qualitys) ? v.qualitys.map(String) : [],
    actions: Array.isArray(v?.actions) ? v.actions.map(String) : [],
  }))
}

/** 从源码里扫出它主动请求的域名（给设置页做「会外联」提示） */
export function scanOutbound(code: string): string[] {
  const set = new Set<string>()
  const re = /https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(code))) {
    const host = m[1].toLowerCase()
    // 平台自家域名不算「外联」
    if (/(^|\.)(qq\.com|kugou\.com|kuwo\.cn|126\.net|163\.com|migu\.cn)$/.test(host)) continue
    set.add(host)
  }
  return [...set].slice(0, 12)
}

/** 路径 → 稳定 id（短 hash，避免文件名里的中文/空格进 DOM id） */
export function hashId(input: string): string {
  let h1 = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    h1 ^= input.charCodeAt(i)
    h1 = Math.imul(h1, 0x01000193)
  }
  return (h1 >>> 0).toString(36)
}

const stripExt = (name: string) => name.replace(/\.js$/i, '')

/**
 * 从脚本头部的注释里抠元数据：洛雪音源脚本约定用 `/*! … *\/` 块写
 * `@name / @version / @author`，用户看到的「音源叫什么」应该以它为准——
 * 文件名经常是「洛雪音源1.js」「下载 (3).js」这种，拿它当名字没法看。
 * 脚本自己在 inited 里带的 meta 优先级更高（个别脚本会动态生成名字）。
 */
export function parseHeaderMeta(code: string): { name?: string; version?: string; author?: string } {
  const head = code.slice(0, 6000)
  const grab = (key: string): string | undefined => {
    const m = new RegExp(`@${key}[ \\t]+([^\\r\\n]+)`, 'i').exec(head)
    if (!m) return undefined
    // 行尾可能是块注释的收口 `*/`，一起去掉
    const v = m[1].replace(/\*\/\s*$/, '').trim()
    return v || undefined
  }
  const ver = grab('version')?.replace(/^v/i, '')
  return { name: grab('name'), version: ver, author: grab('author') }
}

function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(msg)), ms)
    p.then(v => { clearTimeout(t); resolve(v) }, e => { clearTimeout(t); reject(e) })
  })
}
