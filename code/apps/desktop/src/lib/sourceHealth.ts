/**
 * 音源体检：判断一个音源脚本「还能不能用」，并把判坏的标灰。
 *
 * 为什么要有它：播放失败时界面上只有一句「暂时取不到音源」，到底是网络、版权，
 * 还是脚本里写死的解析站挂了，用户和我们都分不出来。2026-12-04 那台真机上
 * 5 个脚本里有 3 个的解析域名（`music.bxa241d4.shop` / `api.liuyunidc.cn` /
 * `api.ygking.top`）已经**没有 DNS 记录**了——这种东西不会自愈，却照样排在
 * 降级链里，每首歌先吃掉一次超时预算再让位。
 *
 * 两条证据线，结论分开算：
 *   1. **域名探活**（这里 `check`）：脚本里写死的外联域名还键不键在。
 *      DNS 没了 / 拒绝连接 / 证书崩了 = 硬证据；超时、429、5xx 一律**不算坏**
 *      —— 那是我方此刻网络差或被限流，拿它标灰会误伤（星海那两个域名就是被
 *      限流 429 的，其实活着）。
 *   2. **真实取链**（`note`，从 SourceManager 的 onResult 来）：最硬的证据，
 *      但要先滤掉版权类失败——「这首它没版权」是正常的，怪不到脚本头上。
 *
 * **标灰必须迟钝，洗白必须灵敏**（用户 2026-12-04 明确交代「不能偶尔失败一次
 * 就标灰」）：
 *   · 域名探测要连续 3 轮判坏、且首末两轮隔了 ≥10 分钟，才落「失效」；
 *     这样连点三次「体检」不会把自己骗进灰色。
 *   · 运行时取链要连续 6 次失败、且落在 ≥3 首不同的歌上，才落「失效」；
 *     连续 3 次 / ≥2 首只给「可疑」。
 *   · 任意一次正常（探测到多数域名可达，或刚取链成功）立刻洗白，不等第二轮
 *     —— 偶尔抽一下的源被永久标灰，比不标灰更糟。
 *
 * 标灰**不等于禁用**：只是把它排到降级链最后（见 `SourceManager.setUnhealthy`），
 * 用户仍可在设置里手动切过去；删除 / 停用还是他自己决定。
 */
import { invoke, isNative } from './bridge'
import { KEYS, settings } from './settings'

export type HostState = 'ok' | 'limit' | 'timeout' | 'dns' | 'tls' | 'refused' | 'error'

export interface HostProbe {
  host: string
  state: HostState
  /** HTTP 状态码；0 = 根本没拿到响应 */
  status: number
  ms: number
}

export type HealthVerdict = 'unknown' | 'ok' | 'weak' | 'down'

export interface HealthRecord {
  /** 上次域名探测的时间（0 = 没探过） */
  at: number
  hosts: HostProbe[]
  /** 探测侧结论 */
  probe: HealthVerdict
  /** 探测侧：连续「多数域名不可达」的轮次，以及这一串的第一轮时间 */
  badRuns: number
  badSince: number
  /** 运行时侧：连续「网络类」取链失败次数，以及落在哪几首歌上 */
  runBad: number
  runSongs: string[]
  runMsg?: string
  /** 上次取链成功的时间：成功是比探测更硬的证据，30 分钟内不许被判灰 */
  okAt: number
  reason?: string
}

export interface HealthTarget {
  id: string
  name: string
  /** 脚本会外联的域名（`scanOutbound` 扫出来的） */
  outbound: string[]
}

/** 单个域名探测的超时。比取链的 6s 短一点：体检是批量动作，慢就不值得 */
const PROBE_TIMEOUT_MS = 5_000
/** 一个脚本最多探几个域名（脚本里常写十几个，探完要几十秒） */
const MAX_HOSTS = 6
/** 全局并发：一个脚本内部是并行的，几条脚本一起跑别把手机网络打爆 */
const MAX_CONCURRENT = 6

/** 连续几轮「多数域名不可达」才考虑判失效 */
const BAD_RUNS_TO_GRAY = 3
/** 且首末两轮至少要隔这么久——防「连点三次体检」自己骗自己 */
const GRAY_SPAN_MS = 10 * 60_000
/** 运行时连续失败几次 → 可疑 / 失效（后者还要求 ≥3 首不同的歌） */
const RUN_BAD_TO_WEAK = 3
const RUN_BAD_TO_GRAY = 6
/** 刚取链成功过就不许判灰的时间窗 */
const FRESH_OK_MS = 30 * 60_000
/** 运行时失败触发的自动体检，同一个源最多这么久一次 */
const AUTO_PROBE_GAP_MS = 10 * 60_000

/** 存盘用的键：`Record<音源 id, HealthRecord>` */
let records: Record<string, HealthRecord> = {}
let loaded: Promise<void> | null = null
let saveTimer: ReturnType<typeof setTimeout> | null = null
const listeners = new Set<() => void>()
let targetsOf: (() => HealthTarget[]) | null = null
/** 正在体检的音源 id（界面上要显示「体检中」） */
const checking = new Set<string>()

/* ---------------- 存取 ---------------- */

function emptyRecord(): HealthRecord {
  return { at: 0, hosts: [], probe: 'unknown', badRuns: 0, badSince: 0, runBad: 0, runSongs: [], okAt: 0 }
}

function ensure(targetId: string): HealthRecord {
  let r = records[targetId]
  if (!r) {
    r = emptyRecord()
    records[targetId] = r
  }
  return r
}

function ensureLoaded(): Promise<void> {
  if (!loaded) {
    loaded = (async () => {
      const raw = await settings.get<Record<string, HealthRecord>>(KEYS.sourcesHealth)
      if (raw && typeof raw === 'object') {
        /* 老版本存档可能缺字段：逐条补默认值，别让 undefined 参与比较 */
        for (const [id, r] of Object.entries(raw)) records[id] = { ...emptyRecord(), ...r }
      }
      /*
       * 读盘之后必须通知一次：订阅方（设置页 / SourceManager 的失效名单）
       * 是拿空表订阅的，不通知就永远显示「还没体检过」，重启后灰标也会丢。
       */
      emitChange()
    })()
  }
  return loaded
}

/** 供界面主动拉一次存档（挂载时调，别等第一次体检） */
export async function load(): Promise<void> {
  await ensureLoaded()
}

/**
 * 落盘要合并写。
 *
 * 一轮体检会连着改好几个源；每条都 `store.set` 就是几十次磁盘写，
 * 在手机上足够卡出一帧掉帧。合并到 600ms 之后写一次。
 */
function scheduleSave(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    void settings.set(KEYS.sourcesHealth, records)
  }, 600)
}

export function emitChange(): void {
  for (const fn of listeners) {
    try { fn() } catch { /* 订阅方自己的异常不能打断体检 */ }
  }
}

export function subscribe(fn: () => void): () => void {
  listeners.add(fn)
  fn()
  return () => { listeners.delete(fn) }
}

export function recordOf(id: string): HealthRecord | undefined {
  return records[id]
}

export function isChecking(id: string): boolean {
  return checking.has(id)
}

/** 让体检模块知道「现在装了哪些脚本、各自的域名」——不反向 import，避免循环依赖 */
export function bindTargets(fn: () => HealthTarget[]): void {
  targetsOf = fn
}

/* ---------------- 单域名探活 ---------------- */

/** 错误文案 → 硬/软分类。宿主各自抛的异常文本不一样，只能按关键词认 */
function classifyError(msg: string): HostState {
  const m = msg.toLowerCase()
  if (/refused|econnrefused|拒绝/.test(m)) return 'refused'
  if (/tls|ssl|certificate|handshake|证书|握手/.test(m)) return 'tls'
  if (/timeout|timed out|超时/.test(m)) return 'timeout'
  if (/resolve|lookup|getaddrinfo|nodename|name or service not known|enotfound|eai_|无法解析|未知主机|unable to resolve/.test(m)) return 'dns'
  return 'error'
}

/** 硬失败：这个域名**确定**没了。其余（超时 / 限流 / 未知错误）都不许拿来判灰 */
function isHard(state: HostState): boolean {
  return state === 'dns' || state === 'refused' || state === 'tls'
}

function isAlive(state: HostState): boolean {
  return state === 'ok' || state === 'limit'
}

async function probeOnce(url: string): Promise<{ state: HostState; status: number; ms: number }> {
  const t0 = Date.now()
  try {
    const r = await invoke<{ status: number }>('net_request', {
      req: { url, method: 'GET', timeout: PROBE_TIMEOUT_MS },
    })
    const status = Number(r?.status ?? 0)
    const ms = Date.now() - t0
    if (!status) return { state: 'error', status, ms }
    /* 429 / 503 是「它在，只是嫌我烦」。这种尤其不能标灰——限流会自己恢复 */
    if (status === 429 || status === 503) return { state: 'limit', status, ms }
    return { state: 'ok', status, ms }
  } catch (e) {
    return {
      state: classifyError(e instanceof Error ? e.message : String(e)),
      status: 0,
      ms: Date.now() - t0,
    }
  }
}

/**
 * 探一个域名。
 *
 * 只请求**根路径**：要的是「DNS 通不通、TLS 通不通、有没有人应答」，
 * 不是「这个接口现在返回什么」。所以 404 / 403 / 401 全算活着——
 * 解析站把 API 挂到 `/api/xxx` 上，根路径 404 是常态，拿它当死会全标灰。
 *
 * 先 https，**失败了再补一次 http**：脚本里不少站是纯 HTTP 的（只是接口不安全，
 * 不是死了）。少了这一步，纯 HTTP 的站会因为「TLS 握手失败」被硬判死。
 * DNS 解析不出来就不必再试——换协议也解析不出来。
 */
async function probeHost(host: string): Promise<HostProbe> {
  const t0 = Date.now()
  const first = await probeOnce(`https://${host}/`)
  if (first.state === 'ok' || first.state === 'limit' || first.state === 'dns' || first.state === 'timeout') {
    return { host, ...first }
  }
  const second = await probeOnce(`http://${host}/`)
  if (isAlive(second.state)) return { host, ...second, ms: Date.now() - t0 }
  return { host, ...first }
}

/* 全局并发闸门 */
let activeProbes = 0
const waiting: Array<() => void> = []
async function gated<T>(fn: () => Promise<T>): Promise<T> {
  if (activeProbes >= MAX_CONCURRENT) await new Promise<void>(res => waiting.push(res))
  activeProbes++
  try {
    return await fn()
  } finally {
    activeProbes--
    waiting.shift()?.()
  }
}

/* ---------------- 结论 ---------------- */

/**
 * 把一轮域名探测折算成结论。
 *
 * 判坏的依据是「**死的比活的多**」，不是「有死的」：
 * 脚本里常常写好几个备用解析站，挂一个还能用，这种只算可疑。
 */
function applyProbe(rec: HealthRecord, hosts: HostProbe[], now: number): void {
  rec.at = now
  rec.hosts = hosts
  if (!hosts.length) {
    /* 没有外联域名（纯走平台官方接口的脚本）：探活这一路没有证据，交给运行时 */
    rec.probe = 'unknown'
    rec.reason = undefined
    rec.badRuns = 0
    rec.badSince = 0
    return
  }
  const dead = hosts.filter(h => isHard(h.state))
  const alive = hosts.filter(h => isAlive(h.state))
  const badRun = dead.length > 0 && dead.length > alive.length

  if (!badRun) {
    /*
     * 洗白是**立刻**的：哪怕上一轮全灭，这一轮只要多数可达就清空计数。
     * 已经判灰的也一起解除——死灰复燃的源不该永远背着这个标记。
     */
    rec.badRuns = 0
    rec.badSince = 0
    if (!dead.length) {
      /*
       * 一个死的都没有，但也**一个都没应答**（全超时 / 全被限流）：
       * 这时候说「正常」是在骗人——改成可疑，并且不判灰（慢网不该被标死）。
       */
      if (alive.length === 0 && hosts.length > 0) {
        rec.probe = 'weak'
        rec.reason = '域名能解析但都没应答（超时 / 限流），先不下结论'
        return
      }
      rec.probe = 'ok'
      rec.reason = undefined
    } else {
      rec.probe = 'weak'
      rec.reason = `${dead.map(h => h.host).join('、')} 不可达，其余正常`
    }
    return
  }

  rec.badRuns += 1
  if (!rec.badSince) rec.badSince = now
  const spanOk = now - rec.badSince >= GRAY_SPAN_MS
  const names = dead.map(h => h.host).join('、')
  if (rec.badRuns >= BAD_RUNS_TO_GRAY && spanOk) {
    rec.probe = 'down'
    rec.reason = `${names} 不可达（连续 ${rec.badRuns} 次）`
  } else {
    rec.probe = 'weak'
    /* 把「还差什么」写清楚：用户看到「可疑」会问凭什么，这句话就是答案 */
    rec.reason = `${names} 不可达（第 ${rec.badRuns} 次；连续 ${BAD_RUNS_TO_GRAY} 次且间隔 ≥${Math.round(GRAY_SPAN_MS / 60_000)} 分钟才判失效）`
  }
}

/**
 * 当前结论。**运行时证据比探测证据先算**，因为「刚取链成功」能一票否决灰。
 */
export function verdictOf(rec?: HealthRecord): HealthVerdict {
  if (!rec) return 'unknown'
  const freshOk = rec.okAt > 0 && Date.now() - rec.okAt < FRESH_OK_MS
  if (rec.probe === 'down') return freshOk ? 'weak' : 'down'
  if (!freshOk && rec.runBad >= RUN_BAD_TO_GRAY && rec.runSongs.length >= 3) return 'down'
  if (rec.probe === 'weak') return 'weak'
  if (!freshOk && rec.runBad >= RUN_BAD_TO_WEAK && rec.runSongs.length >= 2) return 'weak'
  /*
   * 没探到域名、也没成功过：不下结论。
   * 尤其不能返回 `ok` —— 那会让界面显示「正常」，而实际上它一次都没被验过。
   */
  if (rec.probe === 'unknown' && (rec.runBad > 0 || rec.okAt === 0)) return 'unknown'
  return 'ok'
}

/** 结论的一句话解释（界面上灰/黄标记的副标题） */
export function reasonOf(rec?: HealthRecord): string {
  if (!rec) return ''
  const v = verdictOf(rec)
  if (v === 'unknown') return rec.at ? '没有可探测的外联域名，只能看取链结果' : '还没体检过'
  if (v === 'down') {
    if (rec.probe === 'down') return rec.reason ?? '域名全部不可达'
    return `连续 ${rec.runBad} 次取链失败，涉及 ${rec.runSongs.length} 首不同的歌`
  }
  if (v === 'weak') {
    if (rec.probe === 'down') return '上次探测全部不可达，但刚取链成功过，先不下结论'
    if (rec.probe === 'weak' && rec.reason) return rec.reason
    if (rec.runBad > 0) return `连续 ${rec.runBad} 次取链失败（${rec.runSongs.length} 首），还不够判失效`
  }
  return rec.at ? '域名均可访问' : '取链正常'
}

/* ---------------- 体检 ---------------- */

/**
 * 体检指定音源（`ids` 为空 = 全部）。
 *
 * 每个脚本的域名**并行**探，脚本之间 3 条同时跑，靠 `gated` 把总并发压在 6 以内。
 */
export async function check(ids: string[] = [], onTick?: (done: number, total: number) => void): Promise<void> {
  if (!isNative) return
  await ensureLoaded()
  const all = targetsOf?.() ?? []
  const list = ids.length ? all.filter(t => ids.includes(t.id)) : all
  if (!list.length) return

  for (const t of list) checking.add(t.id)
  emitChange()

  const queue = [...list]
  let done = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const t = queue.shift()
      if (!t) return
      const hosts = t.outbound.slice(0, MAX_HOSTS)
      const probes = await Promise.all(hosts.map(h => gated(() => probeHost(h))))
      applyProbe(ensure(t.id), probes, Date.now())
      checking.delete(t.id)
      done += 1
      onTick?.(done, list.length)
      emitChange()
      scheduleSave()
    }
  }
  await Promise.all([worker(), worker(), worker()])
}

/* ---------------- 运行时记账 ---------------- */

/**
 * 这条取链失败算不算「网络 / 脚本坏了」。
 *
 * 一半的取链失败其实是**这首歌它没有版权**——那很正常，不该记在脚本头上。
 * 所以先按文案把版权 / 会员类排掉，再要求有网络类线索。
 */
function isNetworkish(msg: string): boolean {
  const m = msg || ''
  if (/版权|暂无|无版权|不支持|未登录|请登录|登录|会员|vip|付费|下架|试听|只能试听/i.test(m)) return false
  return /超时|timeout|timed out|network|网络|resolve|lookup|enotfound|econn|socket|握手|tls|ssl|http|连接|失败|错误|error|异常/i.test(m)
}

/**
 * 报告一次取链结局（由 `sourceManager.onResult` 调用）。
 *
 * 成功：清空运行时计数 + 记下时间。**不动探测结论**——域名死了是客观事实，
 * 只是「刚取链成功」会让它暂时不判灰（见 `verdictOf` 的 freshOk）。
 */
export function note(e: { sourceId: string; ok: boolean; songKey: string; error?: string }): void {
  void ensureLoaded().then(() => {
    const rec = ensure(e.sourceId)
    if (e.ok) {
      rec.okAt = Date.now()
      rec.runBad = 0
      rec.runSongs = []
      rec.runMsg = undefined
      emitChange()
      scheduleSave()
      return
    }
    if (!isNetworkish(e.error ?? '')) return
    rec.runBad += 1
    if (!rec.runSongs.includes(e.songKey)) rec.runSongs.push(e.songKey)
    /* 只留最近 8 首，判断「是不是跨了多首」用不着更多 */
    if (rec.runSongs.length > 8) rec.runSongs = rec.runSongs.slice(-8)
    rec.runMsg = (e.error ?? '').slice(0, 80)
    /*
     * 每次网络类失败都顺手补一次域名探测（同一个源最多 10 分钟一次）。
     *
     * 不等到「可疑」才探：真实失败只是一句「这次没成」，探活才能说清是
     * 「域名挂了」还是「接口换了」。而且探测轮次本身就是判灰的分母——
     * 让它跟着真实失败自动累积，用户不用盯着点「体检」也能攒够 3 轮。
     */
    if (Date.now() - rec.at > AUTO_PROBE_GAP_MS && !checking.has(e.sourceId)) {
      void check([e.sourceId])
    }
    emitChange()
    scheduleSave()
  })
}

/** 判「失效」的音源 id（喂给 `sourceManager.setUnhealthy`，只影响降级链顺序） */
export function downIds(): string[] {
  return Object.keys(records).filter(id => verdictOf(records[id]) === 'down')
}
