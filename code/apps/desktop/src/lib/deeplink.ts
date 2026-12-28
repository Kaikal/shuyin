/**
 * 分享链接的落地处理：`shuyin://song?p=tx&id=…&t=…&a=…`
 *
 * 场景：别人收到我们分享出去的卡片 / 文字，点开链接 →
 *   · 装了疏音 → 落地页跳这个 scheme → 系统把 App 拉起来 → 直接放这首歌；
 *   · 没装 → 落地页显示下载引导（那一半在官网，不在 App 里）。
 *
 * **只带歌名歌手也能播**：id 是「更准一点」的可选项。链接被转发多次、
 * 平台把 id 换掉、或者分享的是本地文件（没有平台 id）时，靠歌名 + 歌手在
 * 该平台搜一次，取第一条 —— 找不到就原样报错，不硬播。
 *
 * 参数刻意用短名（p/id/t/a）：微信把长链接折成两行，越短越不容易被截断。
 */
import { ALL_PLATFORMS, type PlatformSource, type SearchSong } from '@shuyin/lx-provider'
import { apiFor } from './online'

export interface DeepLink {
  /** 平台（没有就各平台都试） */
  platform?: PlatformSource
  /** 平台内的歌曲 id（QQ 是 songmid、酷我是 rid、酷狗是 hash） */
  id?: string
  title: string
  artist: string
}

/**
 * 解析深链。不是 `shuyin://song` 一律返回 null（别把别的 scheme 当歌播）。
 */
export function parseDeeplink(raw: string): DeepLink | null {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (u.protocol !== 'shuyin:') return null
  /* `shuyin://song?…` 的 host 是 song；也认 `shuyin:///song?…` 这种写法 */
  const host = (u.hostname || u.pathname.replace(/^\/+/, '')).toLowerCase()
  if (host !== 'song' || u.username || u.password || u.port) return null
  if (u.hostname && u.pathname && u.pathname !== '/') return null
  const q = u.searchParams
  const title = (q.get('t') || '').trim()
  const artist = (q.get('a') || '').trim()
  if (!title) return null
  const p = (q.get('p') || '').trim()
  const known = (ALL_PLATFORMS as string[]).includes(p)
  return {
    platform: known ? (p as PlatformSource) : undefined,
    id: (q.get('id') || '').trim() || undefined,
    title,
    artist,
  }
}

/**
 * 按深链找出「这一次要点的那首歌」。
 *
 * 顺序：指定平台先搜（带 id 的优先命中同 id）→ 其余平台按同样规则找第一首。
 * 都搜不到返回 null，由调用方提示，不要随便拿个热门歌顶上。
 */
export async function resolveDeeplink(link: DeepLink): Promise<SearchSong | null> {
  const order = link.platform
    ? [link.platform, ...ALL_PLATFORMS.filter(s => s !== link.platform)]
    : [...ALL_PLATFORMS]
  const kw = [link.title, link.artist].filter(Boolean).join(' ')
  for (const s of order) {
    const api = apiFor(s)
    if (!api?.supportsSearch) continue
    try {
      const r = await api.search(kw, 1, 30)
      if (!r.list.length) continue
      if (link.id) {
        /* QQ 的 songmid 与 `id` 在不同接口里可能互换，两边都比一次 */
        const hit = r.list.find(x => x.id === link.id || x.songmid === link.id)
        if (hit) return hit
      }
      return r.list[0]
    } catch {
      /* 这个平台搜失败就换下一个，别让一次超时堵死整条链 */
    }
  }
  return null
}
