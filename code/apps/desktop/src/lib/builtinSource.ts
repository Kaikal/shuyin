/**
 * 隐藏兜底音源（不是音源列表里的音源，也不绕过「没导入音源不能听歌」）。
 *
 * 作用：用户已经导入并启用音源、但第三方音源脚本临时全挂时，前端取链和后台
 * 原生 relay 还有一条独立通道（官方直连 + 同曲跨平台搜索）。
 *
 * 远程更新：
 *   · 安装包里带一份 `builtin-fallback.js` 兜底（离线/首次启动可用）；
 *   · 启动后先读设置里的上次远端缓存（很快），再异步拉取远端最新脚本
 *     （Gitee OTA 仓 / 官网 / GitHub 三路），通过大小与关键标记校验后写入
 *     设置缓存；之后取链/原生链表自动使用新版；
 *   · 拉取失败完全静默，继续用缓存或内置版本，不影响启动与播放。
 */
import type { HttpClient } from '@shuyin/lx-provider'
import embeddedCode from '../../../../packages/lx-provider/src/builtin-fallback.js?raw'
import { KEYS, settings } from './settings'

const REMOTE_URLS = [
  'https://gitee.com/ghpgitee/shuyin-update/raw/master/builtin-fallback.js',
  'https://shuyin.pages.dev/builtin-fallback.js',
  'https://raw.githubusercontent.com/Kaikal/shuyin-website/main/builtin-fallback.js',
]
const REFRESH_MS = 30 * 60 * 1000
const FETCH_TIMEOUT_MS = 4000

/** 远程脚本合法的最小校验：防半截响应 / 错误页顶掉可用兜底 */
function validCode(code: unknown): code is string {
  if (typeof code !== 'string') return false
  const s = code.trim()
  if (s.length < 5000 || s.length > 300_000) return false
  return s.includes('@name 内置兜底音源')
    && s.includes("lx.on('request'")
    && s.includes('musicUrl')
    && s.includes("lx.send('inited'")
}

export interface BuiltinSource {
  /** 当前生效脚本（内置 or 缓存 or 刚拉到的远端新版） */
  code(): string
  /** 立刻尝试刷新一次（失败静默） */
  refresh(force?: boolean): Promise<void>
  /** 上次远端缓存读取完成（不含网络拉取，避免阻塞启动） */
  ready(): Promise<void>
}

export function createBuiltinSource(http: HttpClient): BuiltinSource {
  let code = validCode(embeddedCode) ? embeddedCode : ''
  let started = false
  let inflight: Promise<void> | null = null
  let lastFetch = 0
  let cacheReady: Promise<void> = Promise.resolve()

  async function refresh(force = false): Promise<void> {
    if (inflight) return inflight
    const now = Date.now()
    if (!force && now - lastFetch < REFRESH_MS) return
    lastFetch = now
    inflight = (async () => {
      for (const url of REMOTE_URLS) {
        try {
          const res = await http.request({ url, method: 'GET', timeout: FETCH_TIMEOUT_MS })
          if (res.status === 200 && validCode(res.body)) {
            code = res.body
            try { await settings.set(KEYS.builtinFallback, code) } catch { /* ignore */ }
            return
          }
        } catch { /* 这一路失败换下一路 */ }
      }
    })().finally(() => { inflight = null })
    return inflight
  }

  function start(): void {
    if (started) return
    started = true
    /* 先吃上次远端缓存：比包里那份新，网络不通时也能用 */
    cacheReady = (async () => {
      try {
        const cached = await settings.get<string>(KEYS.builtinFallback)
        if (validCode(cached)) code = cached
      } catch { /* 缓存读不到用内置 */ }
    })()
    void cacheReady.then(() => refresh(true)).catch(() => {})
    if (typeof window !== 'undefined') {
      window.setInterval(() => {
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          void refresh().catch(() => {})
        }
      }, REFRESH_MS)
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') void refresh().catch(() => {})
        })
      }
    }
  }

  start()

  return {
    code: () => code,
    refresh,
    ready: () => cacheReady,
  }
}
