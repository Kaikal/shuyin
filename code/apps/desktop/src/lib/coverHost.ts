/**
 * 封面地址归一（展示 / 落盘共用）。
 *
 * 酷我的图有一部分挂在 `imgN.kwcdn.kuwo.cn` 上，那个域名没有自己的证书
 * （握手只给 qcloud 共享证书），WebView 里 https 直接 `resource.error IMG`。
 * 同路径的 `imgN.kuwo.cn` 证书有效、实测 200，旧版音源数据和旧存档里可能还留着
 * 坏地址，所以展示和下载前都统一改写一遍。
 */
const KW_CDN = /^(https?:)?\/\/((?:img\d+|star))\.kwcdn\.kuwo\.cn(?=\/)/i

export function normalizeCoverUrl(cover: string | null | undefined): string | undefined {
  if (!cover) return undefined
  const s = cover.trim()
  if (!s) return undefined
  if (KW_CDN.test(s)) return s.replace(KW_CDN, 'https://$2.kuwo.cn')
  return s
}
