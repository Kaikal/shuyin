/**
 * 分享内容：原平台歌曲链接 + 自绘卡片图。
 *
 * 两条路线，刻意**不接微信/QQ SDK**：
 *
 *   · **链接**：我们手里本来就有平台 id（`SearchSong.source` + `id`/`songmid`），
 *     拼一个官方发布的歌曲页地址就行。微信里是可点的蓝字，点开直接进
 *     QQ音乐 / 网易云 / 酷我的那一首歌 —— 对收到的人比「跳我们的落地页」更有用。
 *   · **卡片图**：QQ音乐 / 酷狗那种带播放键的音乐卡片要微信开放平台的音乐类资质，
 *     第三方拿不到；但「发一张图」系统分享面板本来就支持（安卓 EXTRA_STREAM /
 *     iOS UIActivityViewController），于是我们自己画一张：封面 + 歌名 + 歌手 +
 *     官网二维码。视觉上够接近，而且零审核、零依赖。
 *
 * 卡片在 canvas 上画。**封面必须先进成 data URL** 才能画：平台图床 / 本地文件
 * 都是跨源的，直接 `img.src = …` 画上去会污染画布，`toDataURL()` 当场抛
 * SecurityError。所以字节一律走原生（`read_b64_abs` 读本地、`net_request`
 * wantBytes 读网络），拼成 `data:` 之后画布是干净的，连取主色都能做。
 */
import qrcode from 'qrcode-generator'
import { PLATFORM_NAMES, type SearchSong } from '@shuyin/lx-provider'
import { invoke } from './bridge'
import { SITE_URL, SITE_HOST } from './site'
import { normalizeCoverUrl } from './coverHost'
import { cachedCoverPath } from './mediaCache'

/* ------------------------------------------------------------------ */
/* 原平台链接                                                          */
/* ------------------------------------------------------------------ */

export interface PlatformLink {
  url: string
  /** 「QQ音乐」「网易云音乐」… */
  name: string
  /**
   * 精确到这首歌了吗。
   *
   * 酷狗网页没有可以拿 id 拼出来的歌曲页（官方 App 分享走的是带签名链路的
   * `chain` 参数，我们拿不到），只能退到搜索结果页 —— 那是「找得到」而不是
   * 「直达」，文案上要区别对待，不能让用户以为点进去就开始放了。
   */
  exact: boolean
}

/**
 * 归一化：去括号内容（Live / Remix）、去 feat、去标点空格、小写。
 * 与 `online.ts` 的 `normText` 同义；这里不 import 它 —— 那是取链内部的私有函数，
 * 分享不该跟它绑在一起。
 */
function norm(s: string): string {
  return (s || '')
    .toLowerCase()
    .replace(/[（(【\[][^）)】\]]*[）)】\]]/g, '')
    .replace(/\b(feat|ft)\.?\s.*$/, '')
    .replace(/[\s·・\-_—–/\\.,'"，。、！？:：;；|]+/g, '')
}

/**
 * 链接指向的那首歌，和播放页上显示的这首歌，是同一首吗。
 *
 * 为什么要有这道检查（2026-12-12）：链接里的 id 来自 `effectiveSong(track.id)`，
 * 也就是「取链时用的那条搜索信息」。对在线曲目它是这首歌自己的 id，没问题；
 * 但**本地文件**是拿歌名歌手模糊匹配出来的（`ensureSong`），匹配一旦错位
 * （同名不同歌、翻唱、歌名只差一个字），分享出去的链接就会指向另一首歌 ——
 * 用户点开发现「和歌名对不上」，比没有链接更糟。所以这里做一次独立核对，
 * 对不上就退成**平台搜索页**（用播放页上的歌名搜，一定找得到）。
 */
function sameSong(t: { title: string; artist: string }, song: SearchSong): boolean {
  const a = norm(t.title)
  const b = norm(song.name)
  if (!a || !b) return false
  const titleOk = a === b || (a.length >= 3 && (a.includes(b) || b.includes(a)))
  if (!titleOk) return false
  const ta = t.artist.split(/\s*[/、]\s*/).map(norm).filter(Boolean)
  const sa = song.singer.map(norm).filter(Boolean)
  /* 任何一边没有歌手信息就只认歌名（冷门文件大量没有歌手标签） */
  if (!ta.length || !sa.length) return true
  return ta.some(x => sa.some(y => x === y || y.includes(x) || x.includes(y)))
}

/** 平台自己的搜索页（找不到精确 id 时的退路） */
function searchUrlFor(p: SearchSong['source'], q: string): string | null {
  const kw = encodeURIComponent(q)
  switch (p) {
    case 'tx': return `https://y.qq.com/n/ryqq/search?w=${kw}`
    case 'wy': return `https://music.163.com/#/search/m/?s=${kw}&type=1`
    case 'kw': return `https://www.kuwo.cn/search/list?key=${kw}`
    case 'kg': return `https://www.kugou.com/yy/html/search.html#searchType=song&searchKeyWord=${kw}`
    default: return null
  }
}

/**
 * 这首歌在它自己平台上的网页地址。
 *
 * 四家的字段和路径各不相同，2026-12-12 用 curl 逐个试过：
 *   · QQ音乐 `songmid` → `y.qq.com/n/ryqq/songDetail/{mid}`（302 到 `/n/ryqq_v2/…`，200）
 *   · 网易云 `id`（纯数字）→ `music.163.com/song?id={id}`（200）
 *   · 酷我   `id` 就是 `rid` → `www.kuwo.cn/play_detail/{rid}`（手机 UA 302 到 m 站，正常）
 *   · 酷狗   `id` 是 hash，`mixsong/{数字 id}.html` 一律 302 回首页 —— 只能给搜索页
 *
 * 传了 `t`（播放页上显示的歌名歌手）就多做一步核对：对不上不打精确链接，
 * 改成用**播放页的歌名**去该平台搜。不传就按老行为（信任传进来的 song）。
 */
export function platformLink(
  song?: SearchSong | null,
  t?: { title: string; artist: string },
): PlatformLink | null {
  if (!song) return null
  const id = (song.id || song.songmid || '').trim()
  if (!id) return null
  const name = PLATFORM_NAMES[song.source] ?? ''
  const fits = t ? sameSong(t, song) : true
  const query = (t?.title || song.name || '').trim() + ' ' + (t?.artist?.split(/\s*[/、]\s*/)[0] || song.singer[0] || '')
  switch (song.source) {
    case 'tx': {
      const mid = (song.songmid || id).trim()
      /* songmid 是大小写敏感的 base62，别做任何归一化 */
      if (fits && /^[0-9A-Za-z]{8,20}$/.test(mid)) {
        return { url: `https://y.qq.com/n/ryqq/songDetail/${mid}`, name, exact: true }
      }
      const u = searchUrlFor('tx', query.trim())
      return u ? { url: u, name, exact: false } : null
    }
    case 'wy': {
      if (fits && /^\d+$/.test(id)) {
        return { url: `https://music.163.com/song?id=${id}`, name: name || '网易云音乐', exact: true }
      }
      const u = searchUrlFor('wy', query.trim())
      return u ? { url: u, name: name || '网易云音乐', exact: false } : null
    }
    case 'kw': {
      if (fits && /^\d+$/.test(id)) {
        return { url: `https://www.kuwo.cn/play_detail/${id}`, name, exact: true }
      }
      const u = searchUrlFor('kw', query.trim())
      return u ? { url: u, name, exact: false } : null
    }
    case 'kg': {
      const q = encodeURIComponent(query.trim())
      return { url: `https://www.kugou.com/yy/html/search.html#searchType=song&searchKeyWord=${q}`, name, exact: false }
    }
    default:
      return null
  }
}

/* ------------------------------------------------------------------ */
/* 分享文本                                                            */
/* ------------------------------------------------------------------ */

/**
 * 分享出去的链接：**指向我们自己的落地页**，不是原平台。
 *
 * 为什么换（2026-12-13 用户要的「装了应用直接放这首歌，没装就开官网」）：
 * 原平台链接点开是 QQ音乐/网易云的网页，收歌的人得装那个 App 才能听；
 * 换成我们这页之后，落地页会先试 `shuyin://song?…`，装了疏音就直接放，
 * 没装就展示下载 —— 同一条链接两种结果，这才是「卡片点进去有用」。
 *
 * 参数尽量短（微信会把长链接折行、截断）：
 *   p=平台  id=平台内 id  t=歌名  a=歌手  c=封面  u=原平台链接（落地页里「在原平台打开」用）
 *
 * `t`/`a` 必须非空：落地页靠 `t`（歌名）唤起 App 搜索播放，`t` 为空时
 * `deeplink.ts` 的 `parseDeeplink` 直接返回 null 不播。从本地文件（没读出
 * 标签）或某些入口分享时 `t.title` 可能是空串，这里用 `song.name` 兜底，
 * 保证发出去的链接永远带歌名（2026-12-26 用户反馈：iPhone 分享链接 `t=` 为空）。
 */
export function shareLink(
  t: { title: string; artist: string },
  song?: SearchSong | null,
): string {
  const base = SITE_URL.replace(/\/+$/, '')
  const u = new URL(`${base}/s`)
  if (song?.source) u.searchParams.set('p', song.source)
  const sid = ((song?.songmid || song?.id) ?? '').trim()
  if (sid) u.searchParams.set('id', sid)
  /* 歌名兜底：t.title 为空时用平台歌名，歌手同理（singer 可能是数组） */
  const title = (t.title || song?.name || '').trim()
  u.searchParams.set('t', title)
  const artist = (t.artist || song?.singer?.[0] || '').trim()
  if (artist) u.searchParams.set('a', artist)
  if (song?.img) u.searchParams.set('c', song.img)
  const pl = platformLink(song, t)
  if (pl) u.searchParams.set('u', pl.url)
  return u.toString()
}

/**
 * 分享出去的那几行字。
 *
 * 只放**一条**链接（我们自己的落地页）：微信 / QQ 只把第一条独立成行的地址
 * 渲染成卡片，两条链接只会让卡片指向第一个、另一条变成纯文本，反而乱。
 * 想回原平台的人在落地页里点「在原平台打开」——`u` 参数就是给它留的。
 */
export function shareLines(t: { title: string; artist: string; album?: string }, song?: SearchSong | null): string {
  return [
    [t.title, t.artist].filter(Boolean).join(' - '),
    t.album ? `专辑：${t.album}` : '',
    /* 链接单独一行：微信 / QQ 只把「独立成行、首尾干净」的地址识别成可点链接 */
    shareLink(t, song),
    '—— 分享自「疏音」',
  ].filter(Boolean).join('\n')
}

/* ------------------------------------------------------------------ */
/* 封面 → data URL                                                     */
/* ------------------------------------------------------------------ */

/** 只用于拉图床的 UA：个别 CDN 认浏览器身份，缺了会回 403 */
const IMG_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function mimeOf(path: string): string {
  const m = /\.(png|webp|gif|jpe?g)(?:[?#]|$)/i.exec(path)
  const ext = m?.[1]?.toLowerCase()
  if (ext === 'png') return 'image/png'
  if (ext === 'webp') return 'image/webp'
  if (ext === 'gif') return 'image/gif'
  return 'image/jpeg'
}

/** 本地文件 → base64（原生读，WebView 里碰不到磁盘） */
async function localB64(path: string): Promise<string | null> {
  try {
    const s = await invoke<string>('read_b64_abs', { path })
    return s && s.length > 64 ? s : null
  } catch {
    return null
  }
}

/** 网络图 → base64（走原生出网口子，顺带绕开 CORS） */
async function remoteB64(url: string): Promise<string | null> {
  try {
    const res = await invoke<{ status: number; bodyB64?: string }>('net_request', {
      req: {
        url,
        method: 'GET',
        headers: { 'User-Agent': IMG_UA, Accept: 'image/*,*/*;q=0.8' },
        wantBytes: true,
        timeout: 8000,
      },
    })
    const b = res?.bodyB64
    if (!b || res.status < 200 || res.status >= 300) return null
    return b
  } catch {
    return null
  }
}

export interface CoverBytes {
  dataUrl: string
  mime: string
}

/**
 * 取封面字节：先本地（已缓存的那张，离线也能用），再远端。
 *
 * `cover` 的三种形态（见 `coverUrlOf`）：本地绝对路径 / http(s) 图床链 / 空。
 * `song.img` 是平台接口给的原始图床链 —— 在线曲目即使 `cover` 已经是本地副本，
 * 也留着它当第二选择。
 */
async function coverBytes(cover?: string | null, img?: string): Promise<CoverBytes | null> {
  const cdn = img && /^https?:\/\//i.test(img) ? img : /^https?:\/\//i.test(cover ?? '') ? cover! : null
  const local = cachedCoverPath(cdn) ?? (cover && !/^https?:\/\//i.test(cover) ? cover : null)

  if (local) {
    const b = await localB64(local)
    if (b) return { dataUrl: `data:${mimeOf(local)};base64,${b}`, mime: mimeOf(local) }
  }
  if (cdn) {
    const fetchUrl = normalizeCoverUrl(cdn) ?? cdn
    const b = await remoteB64(fetchUrl)
    if (b) return { dataUrl: `data:${mimeOf(fetchUrl)};base64,${b}`, mime: mimeOf(fetchUrl) }
  }
  return null
}

/* ------------------------------------------------------------------ */
/* 卡片绘制                                                            */
/* ------------------------------------------------------------------ */

const W = 1080
const H = 1440
/** 卡片正文的左右留白 */
const PAD = 88
/** 兜底底色，封面取不到主色时用它（和播放页的暗底同族） */
const ACCENT: [number, number, number] = [96, 120, 190]

const FONT = '"PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif'

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise(res => {
    const im = new Image()
    im.onload = () => res(im)
    im.onerror = () => res(null)
    im.src = src
  })
}

/** 封面主色：缩到 16×16 求平均，饱和度和亮度都往上提一点，免得整张卡灰掉 */
function dominant(im: HTMLImageElement): [number, number, number] {
  try {
    const n = 16
    const c = document.createElement('canvas')
    c.width = n
    c.height = n
    const x = c.getContext('2d', { willReadFrequently: true })
    if (!x) return ACCENT
    x.drawImage(im, 0, 0, n, n)
    const d = x.getImageData(0, 0, n, n).data
    let r = 0, g = 0, b = 0, k = 0
    for (let i = 0; i < d.length; i += 4) {
      const a = d[i + 3]
      if (a < 200) continue
      const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]
      /* 纯黑纯白的像素没有色彩信息（黑边、白衬底），拉进来只会把主色冲淡 */
      if (lum < 24 || lum > 236) continue
      r += d[i]; g += d[i + 1]; b += d[i + 2]; k++
    }
    if (!k) return ACCENT
    const mix = (v: number) => Math.max(0, Math.min(255, Math.round(v / k)))
    return [mix(r), mix(g), mix(b)]
  } catch {
    return ACCENT
  }
}

const rgba = (c: [number, number, number], a: number) => `rgba(${c[0]},${c[1]},${c[2]},${a})`

/** 往深色方向调（`t`=0 原色，`t`=1 近黑） */
function darken(c: [number, number, number], t: number): [number, number, number] {
  return [Math.round(c[0] * (1 - t)), Math.round(c[1] * (1 - t)), Math.round(c[2] * (1 - t))]
}

/** 圆角矩形路径（不用 `ctx.roundRect`：iOS 16.1 的 WKWebView 上还没有） */
function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const k = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + k, y)
  ctx.lineTo(x + w - k, y)
  ctx.arcTo(x + w, y, x + w, y + k, k)
  ctx.lineTo(x + w, y + h - k)
  ctx.arcTo(x + w, y + h, x + w - k, y + h, k)
  ctx.lineTo(x + k, y + h)
  ctx.arcTo(x, y + h, x, y + h - k, k)
  ctx.lineTo(x, y + k)
  ctx.arcTo(x, y, x + k, y, k)
  ctx.closePath()
}

/** 按宽度折行，最多 `max` 行，超出用省略号 */
function wrap(ctx: CanvasRenderingContext2D, text: string, maxW: number, max: number): string[] {
  const out: string[] = []
  let line = ''
  for (const ch of Array.from(text)) {
    const next = line + ch
    if (ctx.measureText(next).width > maxW && line) {
      out.push(line)
      line = ch
      if (out.length === max) break
    } else {
      line = next
    }
  }
  if (out.length < max && line) out.push(line)
  if (out.length === max) {
    const joined = out.join('')
    if (joined.length < text.length) {
      let last = out[max - 1]
      while (last && ctx.measureText(last + '…').width > maxW) last = last.slice(0, -1)
      out[max - 1] = last + '…'
    }
  }
  return out
}

/**
 * 画二维码（白底 + 黑模块）。
 *
 * `qrcode-generator` 已经在项目里（扫码登录用它），这里只借它的模块矩阵，
 * 自己按卡片尺寸画方块 —— 生成 SVG 再转图片反而多一步。
 */
function drawQr(ctx: CanvasRenderingContext2D, content: string, x: number, y: number, size: number) {
  const qr = qrcode(0, 'M')
  qr.addData(content)
  qr.make()
  const n = qr.getModuleCount()
  /* 静默区 2 个模块：微信 / 系统相机都靠它识别边界，缺了扫不出来 */
  const quiet = 2
  const cell = size / (n + quiet * 2)
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(x, y, size, size)
  ctx.fillStyle = '#0c0e13'
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) ctx.fillRect(x + (c + quiet) * cell, y + (r + quiet) * cell, Math.ceil(cell), Math.ceil(cell))
    }
  }
}

export interface CardInput {
  title: string
  artist: string
  album?: string
  /** 当前曲目的封面字段（本地路径或图床链） */
  cover?: string | null
  /** 在线曲目的原始图床链（`SearchSong.img`） */
  img?: string
  song?: SearchSong | null
}

/**
 * 画一张 1080×1440 的分享卡片，返回 **PNG data URL**。
 *
 * 版式：品牌行 → 大封面 → 歌名 / 歌手 / 专辑 → 细线 → 二维码 + 官网 + 落款。
 * 不用 `ctx.filter` 做毛玻璃：iOS 16 的 WKWebView 上支持不全，画出来会是纯黑。
 */
export async function renderShareCard(input: CardInput): Promise<string> {
  const bytes = await coverBytes(input.cover, input.img)
  const im = bytes ? await loadImage(bytes.dataUrl) : null
  const accent = im ? dominant(im) : ACCENT

  const cv = document.createElement('canvas')
  cv.width = W
  cv.height = H
  const ctx = cv.getContext('2d')
  if (!ctx) throw new Error('画布不可用')
  ctx.textBaseline = 'alphabetic'

  /* 底：主色压暗的竖向渐变，靠近封面那一块再补一道同色光晕 */
  const g = ctx.createLinearGradient(0, 0, 0, H)
  g.addColorStop(0, `rgb(${darken(accent, 0.42).join(',')})`)
  g.addColorStop(0.55, `rgb(${darken(accent, 0.78).join(',')})`)
  g.addColorStop(1, '#08090d')
  ctx.fillStyle = g
  ctx.fillRect(0, 0, W, H)

  const glow = ctx.createRadialGradient(W / 2, 480, 40, W / 2, 480, 600)
  glow.addColorStop(0, rgba(accent, 0.55))
  glow.addColorStop(1, rgba(accent, 0))
  ctx.fillStyle = glow
  ctx.fillRect(0, 0, W, H)

  /* 品牌行：左边「疏音」，右边平台名（有平台链接才写，避免凭空断言来源） */
  const link = platformLink(input.song, { title: input.title, artist: input.artist || '' })
  ctx.font = `600 34px ${FONT}`
  ctx.fillStyle = 'rgba(255,255,255,0.82)'
  ctx.textAlign = 'left'
  ctx.fillText('疏音', PAD, 116)
  ctx.font = `400 28px ${FONT}`
  ctx.fillStyle = 'rgba(255,255,255,0.42)'
  ctx.fillText('SHUYIN', PAD + 82, 116)
  if (link) {
    ctx.textAlign = 'right'
    ctx.fillStyle = 'rgba(255,255,255,0.52)'
    ctx.fillText(`来自${link.name}`, W - PAD, 116)
  }

  /* 封面 680×680（居中）。尺寸是倒推出来的：页脚那块（细线 + 二维码 + 官网）
     固定占 1196~1386，正文最多「两行歌名 + 歌手 + 专辑」要停在细线以上，
     再往上推就得出这个高度。 */
  const CS = 680
  const cx = (W - CS) / 2
  const cy = 150
  ctx.save()
  ctx.shadowColor = 'rgba(0,0,0,0.5)'
  ctx.shadowBlur = 60
  ctx.shadowOffsetY = 24
  roundRect(ctx, cx, cy, CS, CS, 32)
  ctx.fillStyle = rgba(darken(accent, 0.4), 1)
  ctx.fill()
  ctx.restore()

  ctx.save()
  roundRect(ctx, cx, cy, CS, CS, 32)
  ctx.clip()
  if (im) {
    /* cover 铺满并居中裁切：平台给的图不一定是正方形 */
    const s = Math.max(CS / im.width, CS / im.height)
    const dw = im.width * s
    const dh = im.height * s
    ctx.drawImage(im, cx + (CS - dw) / 2, cy + (CS - dh) / 2, dw, dh)
  } else {
    const ph = ctx.createLinearGradient(cx, cy, cx + CS, cy + CS)
    ph.addColorStop(0, rgba(darken(accent, 0.25), 1))
    ph.addColorStop(1, rgba(darken(accent, 0.7), 1))
    ctx.fillStyle = ph
    ctx.fillRect(cx, cy, CS, CS)
    ctx.font = `400 200px ${FONT}`
    ctx.fillStyle = 'rgba(255,255,255,0.35)'
    ctx.textAlign = 'center'
    ctx.fillText('♪', W / 2, cy + CS / 2 + 70)
  }
  /* 底部压一层暗角，白色封面也能托住下面那几行字 */
  const sh = ctx.createLinearGradient(0, cy + CS * 0.6, 0, cy + CS)
  sh.addColorStop(0, 'rgba(0,0,0,0)')
  sh.addColorStop(1, 'rgba(0,0,0,0.28)')
  ctx.fillStyle = sh
  ctx.fillRect(cx, cy + CS * 0.6, CS, CS * 0.4)
  ctx.restore()

  /* 文字块：歌名最多两行，逐级给歌手 / 专辑让位（每级都把行高记在 y 上，
     不用固定坐标——否则两行歌名一定压到专辑那一行） */
  let y = cy + CS + 88
  ctx.textAlign = 'center'
  ctx.font = `700 62px ${FONT}`
  ctx.fillStyle = '#ffffff'
  const titleLines = wrap(ctx, input.title || '未知歌曲', W - PAD * 2, 2)
  for (const line of titleLines) {
    ctx.fillText(line, W / 2, y)
    y += 78
  }

  if (input.artist) {
    ctx.font = `400 38px ${FONT}`
    ctx.fillStyle = 'rgba(255,255,255,0.74)'
    y += 12
    ctx.fillText(wrap(ctx, input.artist, W - PAD * 2, 1)[0] ?? '', W / 2, y)
    y += 44
  }
  if (input.album) {
    ctx.font = `400 30px ${FONT}`
    ctx.fillStyle = 'rgba(255,255,255,0.44)'
    y += 14
    ctx.fillText(wrap(ctx, `专辑 · ${input.album}`, W - PAD * 2, 1)[0] ?? '', W / 2, y)
  }

  /* 页脚固定：细线 1196，下面二维码 + 官网。正文最多写到 1180（算好留的余量），
     宁可中间松一点，也不让「歌名两行」的曲子把二维码顶出画面。 */
  const footY = 1196
  ctx.strokeStyle = 'rgba(255,255,255,0.12)'
  ctx.lineWidth = 2
  ctx.beginPath()
  ctx.moveTo(PAD, footY)
  ctx.lineTo(W - PAD, footY)
  ctx.stroke()

  const qs = 156
  const qy = footY + 34
  drawQr(ctx, SITE_URL, PAD, qy, qs)

  ctx.textAlign = 'left'
  ctx.font = `600 34px ${FONT}`
  ctx.fillStyle = 'rgba(255,255,255,0.9)'
  ctx.fillText('扫码下载疏音', PAD + qs + 36, qy + 58)
  ctx.font = `400 27px ${FONT}`
  ctx.fillStyle = 'rgba(255,255,255,0.5)'
  ctx.fillText(SITE_HOST, PAD + qs + 36, qy + 100)

  ctx.textAlign = 'right'
  ctx.font = `400 26px ${FONT}`
  ctx.fillStyle = 'rgba(255,255,255,0.4)'
  ctx.fillText('更简单的本地播放器', W - PAD, qy + 100)

  return cv.toDataURL('image/png')
}
