/**
 * QQ 音乐（tx）
 *
 * **单曲搜索：musicu GET 为主，手机站 smartbox 兜底；不再用 client_search_cp。**
 *
 * 2026-12-20 实网复核：
 *   · `client_search_cp` / `search_for_qq_cp` 都已不稳定，经常挂 5 秒后 HTTP 500
 *     （用户反复看到「QQ 音乐搜索请求失败 500」）；
 *   · `u.y.qq.com/cgi-bin/musicu.fcg` 的 `DoSearchForQQMusicDesktop` 用 **GET + `?data=`**、
 *     `comm.ct/cv/uin` 用字符串 `'19'/'1859'/'0'`、请求头带 `Origin`、参数带 `grp:1`
 *     时可以正常返回 `req.data.body.song.list`（新字段 `file.size_128mp3` 等）；
 *     但间歇性风控会回 `code 2001` 或空列表；
 *   · 被风控时退回 `smartbox_new.fcg`（搜索框补全接口，80~200ms，只给 4 首但够点歌），
 *     搜索页和联想都不再卡死或红 500。
 *
 * `musicu` 的 POST + `musicu()` 限流冷却仍留给**歌单搜索**（`search_type: 3`）。
 */
import { clean, commentText, emojiCode, getJson, getText, imageUrlsOf, postJson } from '../http'
import { PlatformBusyError, asRankId, isRankId, rankRawId } from '../types'
import { lyricText, qrcText, wordLrc } from '../wordLyrics'
import type {
  CommentPage, HotPlaylistItem, HotPlaylistResult, HttpClient, PlatformApi, PlaylistDetail,
  PlaylistSearchItem, PlaylistSearchResult, RankListItem, RankListResult, SearchResult, SearchSong,
  SongComment,
} from '../types'

const HEADERS: Record<string, string> = {
  Referer: 'https://y.qq.com/',
  Origin: 'https://y.qq.com',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
}

const MUSICU = 'https://u.y.qq.com/cgi-bin/musicu.fcg'

/** QQ 手机站搜索框补全：比完整搜索轻得多，也不会 500；搜不到主接口时也拿它兜底 */
async function smartboxSongs(client: HttpClient, keyword: string): Promise<SearchSong[]> {
  const j = await getJson(client,
    `https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?key=${encodeURIComponent(keyword)}`
    + `&format=json&g_tk=5381&inCharset=utf-8&outCharset=utf-8&platform=yqq.json`,
    { headers: HEADERS, timeout: 3_000, retry: 0 })
  const items: any[] = j?.data?.song?.itemlist ?? []
  return items.map((it: any) => normalize({
    mid: it.mid,
    id: it.id,
    name: it.name,
    singer: String(it.singer ?? '')
      .split(/[、/&,，]/).map((x: string) => x.trim()).filter(Boolean)
      .map((name: string) => ({ name })),
    album: {},
    interval: 0,
  }))
}

/** vkeys 搜索的时长字段是中文文本（如「4分29秒」），换算成秒给队列/探活用 */
function parseCnDuration(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.round(v))
  const s = clean(v)
  if (!s) return 0
  if (/^\d+(?:\.\d+)?$/.test(s)) return Math.round(Number(s))
  const m = /^(?:(\d+)\s*分)?\s*(?:(\d+)\s*秒)?$/.exec(s)
  if (m && (m[1] || m[2])) return Number(m[1] || 0) * 60 + Number(m[2] || 0)
  if (s.includes(':')) {
    const parts = s.split(':').map(Number)
    if (parts.every(Number.isFinite)) return parts.reduce((a, b) => a * 60 + b, 0)
  }
  return 0
}

/**
 * 第三方 QQ 搜索备用（api.vkeys.cn）：官方 musicu 被风控 2001 时仍能返回
 * 20~30 首完整歌曲 + 专辑封面（smartbox 只有 4 首且没有 album 字段）。
 */
function normalizeVkeysSong(s: any): SearchSong | null {
  const mid = clean(s?.mid ?? s?.songmid)
  if (!mid) return null
  const id = clean(s?.id ?? s?.songid) || mid
  const name = clean(s?.song ?? s?.name ?? s?.title)
  if (!name) return null
  const singers: string[] = Array.isArray(s?.singer_list) && s.singer_list.length
    ? s.singer_list.map((a: any) => clean(a?.name)).filter(Boolean)
    : clean(s?.singer)
      .split(/\s*[、/&＆,，]\s*/)
      .map(x => x.trim())
      .filter(Boolean)
  const singerText = clean(s?.singer) || singers.join('/')
  const album = clean(s?.album ?? s?.albumname)
  const cover = clean(s?.cover).replace(/^http:\/\//i, 'https://')
  const m = /M000([0-9A-Za-z]+)\.jpg/i.exec(cover)
  const albumMid = m?.[1] || ''
  const img = albumMid ? coverUrl(albumMid) : (cover || undefined)
  const interval = parseCnDuration(s?.interval)
  const raw = {
    ...s,
    mid,
    songmid: mid,
    strMediaMid: clean(s?.strMediaMid) || mid,
    strmediamid: clean(s?.strmediamid) || mid,
    media_mid: clean(s?.media_mid) || mid,
    mediaMid: clean(s?.mediaMid) || mid,
    id,
    songId: id,
    name,
    title: name,
    singer: singerText,
    artist: singerText,
    albumName: album,
    albumname: album,
    albummid: albumMid || undefined,
    interval,
  }
  return {
    id: mid,
    songmid: mid,
    source: 'tx',
    name,
    singer: singers,
    albumName: album,
    albumId: albumMid || undefined,
    interval,
    img,
    raw,
  }
}

async function vkeysSearch(
  client: HttpClient, keyword: string, page: number, limit: number,
): Promise<SearchResult> {
  const n = Math.min(Math.max(limit || 20, 1), 30)
  const p = Math.max(1, page)
  const url = `https://api.vkeys.cn/v2/music/tencent?word=${encodeURIComponent(keyword)}&page=${p}&num=${n}`
  const j = await getJson(client, url, { timeout: 4_500, retry: 1 })
  if (Number(j?.code) !== 200 || !Array.isArray(j?.data)) {
    throw new Error(`QQ 备用搜索失败（code ${String(j?.code ?? '?')}）`)
  }
  const list = j.data.map(normalizeVkeysSong).filter((x: SearchSong | null): x is SearchSong => !!x)
  if (!list.length) throw new Error('QQ 备用搜索返回空结果')
  return { list, total: list.length, source: 'tx' }
}

const https = (u?: string) => (u ? String(u).replace(/^http:\/\//, 'https://') : undefined)

/** 用 album.mid 拼封面，500×500 */
/**
 * 封面：QQ 的图床把尺寸写在路径里，**只有 300 / 500 / 800 三档**
 * （600 会 404，1000 也 404，实测）。这里取 500 当基线——列表小图够清楚，
 * 播放页那种大封面由 `coverUrlOf` 按需要升到 800，见 `lib/coverUrl.ts`。
 *
 * 域名用 **`y.gtimg.cn`（图片 CDN）而不是 `y.qq.com`**：两者内容一样，
 * 但 `y.qq.com` 是网页域名，部分 WebView / 网络环境下拿这张图会失败
 * （2026-12-03 用户报「QQ 音乐搜出来的列表都没有封面」）。列表渲染侧
 * 还有一层「一个域名失败就换另一个」的兜底，见 `lib/coverUrl.ts` 的
 * `alternateCover`。
 */
const coverUrl = (albumMid?: string) => {
  /*
   * **`albummid` 是数字 0（或空串）时不能拼地址。**
   *
   * 2026-12-12 日志里三条 `resource.error IMG .../T002R500x500M0000.jpg`：
   * `client_search_cp` 对没有专辑信息的歌回 `albummid: 0`，`String(0)` 是
   * `"0"`、被当成真值拼出 `M000` + `0` + `.jpg`，图床必定 404 —— 列表里还要
   * 再走一次「换域名重试」，一首歌白打六次请求。
   *
   * 真 mid 形如 `002xxxxx`（数字/字母、至少 4 位），只有它才拼。
   */
  const mid = albumMid == null ? '' : String(albumMid).trim()
  if (mid.length < 4 || /^0+$/.test(mid)) return undefined
  return `https://y.gtimg.cn/music/photo_new/T002R500x500M000${mid}.jpg`
}

/**
 * 这首歌真实可用的档位。
 *
 * 两套字段都要认：
 *   · 老的 `client_search_cp` / `new_json`：顶层 `size128` / `size320` / `sizeflac` / `sizeape`；
 *   · 新的 `musicu` 搜索（2026-12-20 起主用）：`file.size_128mp3` / `file.size_320mp3` /
 *     `file.size_flac` / `file.size_ape`。
 * 值为 0 就是没有这一档；QQ 没有 192k，不猜。
 */
function qualitiesOf(s: any): string[] | undefined {
  const f = s?.file ?? {}
  const has = (...vals: unknown[]) => vals.some(v => Number(v ?? 0) > 0)
  const q: string[] = []
  if (has(s?.size128, f.size_128mp3, f.size128)) q.push('128k')
  if (has(s?.size320, f.size_320mp3, f.size320)) q.push('320k')
  if (has(s?.sizeflac, s?.sizeape, f.size_flac, f.size_ape, f.sizeflac, f.sizeape)) q.push('flac')
  return q.length ? q : undefined
}

function normalize(s: any): SearchSong {
  const album = s.album ?? {}
  const singer = (s.singer ?? []).map((a: any) => clean(a?.name)).filter(Boolean)
  const mid = String(s.mid ?? s.songmid ?? s.id ?? '')
  const file = s.file ?? {}
  /*
   * 新老搜索接口字段名不同：老的顶层 `size128/size320/sizeflac`，新的在
   * `file.size_128mp3/size_320mp3/size_flac/size_ape`；媒体 mid 也从
   * `strMediaMid` 挪到了 `file.media_mid`。音源脚本仍按老字段读，所以把
   * 新字段摊平补回 raw，两套并存。
   */
  const mediaMid = String(
    s.strMediaMid ?? s.strmediamid ?? s.media_mid ?? s.mediaMid ?? file.media_mid ?? '',
  ).trim()
  const sizes: Record<string, number> = {}
  const sizeMap: Array<[string, unknown]> = [
    ['size128', s.size128 ?? file.size_128mp3 ?? file.size128],
    ['size320', s.size320 ?? file.size_320mp3 ?? file.size320],
    ['sizeflac', s.sizeflac ?? file.size_flac ?? file.sizeflac],
    ['sizeape', s.sizeape ?? file.size_ape ?? file.sizeape],
  ]
  for (const [k, v] of sizeMap) if (Number(v ?? 0) > 0) sizes[k] = Number(v)
  return {
    id: mid,
    songmid: mid,
    source: 'tx',
    name: clean(s.name ?? s.title ?? s.songname),
    singer,
    albumName: clean(album?.name ?? s.albumname),
    albumId: album?.mid != null ? String(album.mid) : (s.albummid != null ? String(s.albummid) : undefined),
    interval: Number(s.interval ?? 0) || 0,
    img: coverUrl(album?.mid ?? s.albummid),
    qualities: qualitiesOf({ ...s, ...sizes }),
    // 老字段格式用 `songid` 而不是 `id`，两个都兜一下：
    // 音源脚本取直链时 `songmid` 是主键，`songId` 只作补充
    raw: {
      ...s,
      songmid: mid,
      songId: s.id != null ? String(s.id) : (s.songid != null ? String(s.songid) : mid),
      ...(mediaMid
        ? { strMediaMid: mediaMid, strmediamid: mediaMid, media_mid: mediaMid, mediaMid }
        : {}),
      ...sizes,
      ...(album?.mid != null && s.albummid == null ? { albummid: String(album.mid) } : {}),
    },
  }
}

/** QQ 评论：`rootcommentcontent` 是正文，`middlecommentcontent` 是楼中楼的回复串 */
function toComment(c: any): SongComment {
  const raw = String(c?.content ?? c?.rootcommentcontent ?? '')
  /*
   * QQ 的老接口把图片以 `<img src="...">` 直接塞在正文里。
   * 图片地址交给 `imageUrlsOf` 统一清洗（协议相对补 https、`&amp;` 还原、
   * 只认图片后缀），正文则把标签去掉换成一句占位——两者分开，
   * 这样「图片取不到」至少还剩一句「[图片]」，不会变成一条空白评论。
   */
  const imgs = imageUrlsOf(raw)
  const text = raw.replace(/<img[^>]*>/gi, imgs.length ? ' [图片] ' : ' ').replace(/<[^>]+>/g, '')
  const replies = Array.isArray(c?.middlecommentcontent)
    ? c.middlecommentcontent.slice(0, 3).map((r: any): SongComment => ({
        id: String(r?.subcommentid ?? r?.commentid ?? ''),
        user: clean(r?.nick) || '匿名用户',
        content: emojiCode(commentText(r?.content ?? r?.subcommentcontent)),
        images: [],
        time: Number(r?.time ?? 0) || 0,
        likes: Number(r?.praisenum ?? 0) || 0,
      }))
    : []
  return {
    id: String(c?.commentid ?? ''),
    user: clean(c?.nick) || '匿名用户',
    avatar: c?.avatarurl ? String(c.avatarurl).replace(/^http:\/\//, 'https://') : undefined,
    content: emojiCode(commentText(text)),
    images: imgs,
    time: Number(c?.time ?? 0) || 0,
    likes: Number(c?.praisenum ?? 0) || 0,
    replies: replies.length ? replies : undefined,
  }
}

/**
 * musicu.fcg 统一调用（现在只给**歌单搜索**用）。
 *
 * `code 2001` 的真相（2026-10 实测）：**它是匿名态的时间窗口限流**，窗口大约两三分钟一次。
 * 同一份 payload 隔 30 秒打第二次就一路 2001；换 `comm.ct/cv`、加不加 `grp`、中文还是英文、
 * GET 还是 POST 都一样。所以这里做三件事，而不是傻重试：
 *   1. **结果缓存**（30 分钟）——歌单结果本来就不怎么变
 *   2. **请求节流**（两次真实请求至少隔 900ms）
 *   3. **限流冷却**（150 秒）——连续 3 次 2001 就认账，冷却期内直接抛 PlatformBusyError，
 *      不再把「请求失败」当红字甩给用户
 */
const CACHE_TTL = 30 * 60_000
const MIN_GAP = 900
const COOLDOWN = 150_000

const cache = new Map<string, { at: number; data: any }>()
let nextSlot = 0
let blockedUntil = 0

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

/** 排队等一个发送窗口 */
async function throttle() {
  const now = Date.now()
  const wait = Math.max(0, nextSlot - now)
  nextSlot = Math.max(now, nextSlot) + MIN_GAP
  if (wait > 0) await sleep(wait)
}

async function musicu(client: HttpClient, param: Record<string, unknown>): Promise<any> {
  const key = JSON.stringify(param)
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.data

  if (Date.now() < blockedUntil) {
    throw new PlatformBusyError('tx', blockedUntil - Date.now())
  }

  let data: any = null
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(1200 * attempt)
    await throttle()
    const j = await postJson(client, MUSICU, {
      comm: { ct: '11', cv: '0', uin: '0', format: 'json' },
      req_1: {
        method: 'DoSearchForQQMusicDesktop',
        module: 'music.search.SearchCgiService',
        param,
      },
    }, { headers: HEADERS })
    // **必须 Number()**：这个接口有时把 code 回成字符串 "2001"，
    // 用 `code !== 2001` 严格比较会把限流当业务失败抛出去，用户就一直看到
    // 「QQ 音乐搜索失败（code 2001）」——明明我们本来要静默跳过的就是它。
    const code = Number(j?.req_1?.code ?? 0)
    if (!code) { data = j?.req_1?.data ?? {}; break }
    if (code !== 2001) throw new Error(`QQ 音乐搜索失败（code ${code}）`)
  }

  if (data == null) {
    // 三次都是 2001：进冷却，别再把「搜索失败」甩给用户
    blockedUntil = Date.now() + COOLDOWN
    throw new PlatformBusyError('tx', COOLDOWN, 'QQ 音乐歌单搜索被临时限流，稍后自动恢复（单曲搜索不受影响）')
  }

  cache.set(key, { at: Date.now(), data })
  // 只留最近的几十条，别让长会话把内存吃掉
  if (cache.size > 60) {
    const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, cache.size - 60)
    for (const [k] of oldest) cache.delete(k)
  }
  return data
}

/**
 * 榜单详情：`fcg_v8_toplist_cp.fcg`。
 *
 * `songlist[i].data` 就是标准老格式的歌曲对象（`songmid / songname / singer /
 * albummid / size128 / size320 / sizeflac`），`normalize()` 直接能吃，所以这里
 * 只需要切页 + 把 `topinfo` 里的榜名和封面捞出来。`type=top` 不能省，
 * 省了返回的是普通歌单的结构（没有 `topinfo`）。
 */
async function rankSongs(
  client: HttpClient, topId: string, page: number, limit: number,
): Promise<PlaylistDetail> {
  const begin = (Math.max(1, page) - 1) * limit
  const j = await getJson(client,
    `https://c.y.qq.com/v8/fcg-bin/fcg_v8_toplist_cp.fcg?topid=${encodeURIComponent(topId)}&format=json`
    + `&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0&tpl=3&page=detail&type=top`
    + `&song_begin=${begin}&song_num=${limit}`,
    { headers: HEADERS })
  const songs: SearchSong[] = (j?.songlist ?? [])
    .map((x: any) => x?.data)
    .filter(Boolean)
    .map(normalize)
  const ti = j?.topinfo ?? {}
  const total = Number(j?.total_song_num ?? 0) || songs.length
  return {
    id: asRankId(topId),
    source: 'tx',
    name: clean(ti.ListName),
    cover: https(ti.pic_v12 ?? ti.headPic_v12 ?? ti.pic),
    songCount: total,
    songs,
    total,
    hasMore: begin + songs.length < total,
  }
}

/* ------------------------------------------------------------------ */
/* 登录态                                                              */
/* ------------------------------------------------------------------ */

/*
 * QQ 音乐不走标准的 Authorization：它把「谁在问」写进请求体的 `comm`
 * （`uin` + `authst`（音乐票据）+ 由票据算出的 `g_tk`），cookie 只是顺带。
 * 这套东西 2026-10 实测：匿名打登录态接口一律 `code 40000/500003`，
 * 所以下面这些接口**必须**拿得到 cookie；拿不到就回 null / 抛错，别装作能用。
 */

/** 从登录 cookie 里取 uin + 音乐票据 */
function authOf(client: HttpClient): { uin: string; key: string } | null {
  const raw = client.cookieFor?.('https://u.y.qq.com/') ?? ''
  if (!raw) return null
  const bag = new Map<string, string>()
  for (const part of raw.split(';')) {
    const i = part.indexOf('=')
    if (i <= 0) continue
    const k = part.slice(0, i).trim()
    let v = part.slice(i + 1).trim()
    // 值可能是 URL 编码的（网易云那边踩过同一个坑），解不开就按原样用
    try { v = decodeURIComponent(v) } catch { /* 原样 */ }
    if (!bag.has(k)) bag.set(k, v)
  }
  // QQ 的 uin 常带前导 o（o0123456789），只有数字那部分是账号
  const uin = String(bag.get('uin') || bag.get('wxuin') || bag.get('luin') || '').replace(/\D/g, '')
  const key = bag.get('qm_keyst') || bag.get('qqmusic_key') || bag.get('music_key') || ''
  return uin ? { uin, key } : null
}

/** QQ 网页版的 g_tk（hash33）：登录态按票据算，写死 5381 会被判「凭证不一致」 */
function gtkOf(key: string): number {
  if (!key) return 5381
  let h = 5381
  for (let i = 0; i < key.length; i++) h += (h << 5) + key.charCodeAt(i)
  return h & 0x7fffffff
}

function authComm(a: { uin: string; key: string }) {
  const gtk = gtkOf(a.key)
  return {
    ct: 24,
    cv: 4747474,
    platform: 'yqq.json',
    uin: a.uin,
    g_tk: gtk,
    g_tk_new_20200303: gtk,
    format: 'json',
    inCharset: 'utf-8',
    outCharset: 'utf-8',
    notice: 0,
    need_new_code: 1,
    ...(a.key ? { authst: a.key } : {}),
  }
}

/**
 * 「今天」在哪儿：上海当天 0 点的 Unix 秒（`get_recommend_feed` 的 `time` 是秒级）。
 *
 * 上海是 UTC+8 且没有夏令时，所以把时间整体往前推 8 小时后对一天取整，
 * 再退回来就行——比按本地时区算稳（安卓机的时区可能是任何地方）。
 */
function shanghaiDayStart(nowSec = Math.floor(Date.now() / 1000)): number {
  return nowSec - ((nowSec + 8 * 3600) % 86400)
}

/** 一张日推卡：`disstid` + 它的发布时间（秒，拿不到就是 0） */
interface DailyCard {
  id: string
  time: number
}

/** 卡片上可能叫这几个名字，按顺序取第一个能解析成数字的 */
const cardTime = (node: any): number => {
  for (const k of ['time', 'ctime', 'create_time', 'publish_time', 'start_time']) {
    const v = Number(node?.[k])
    if (Number.isFinite(v) && v > 0) return v
  }
  return 0
}

/**
 * 递归收集所有 `subtype === 510` 的卡片。
 *
 * 不能见到第一张就返回：同一屏 feed 里可能同时有昨天那张和今天新生成的，
 * 顺序不保证，只有把它们都收齐才能挑出今天的。
 */
function collectDailyCards(node: any, out: DailyCard[], depth = 0): void {
  if (!node || typeof node !== 'object' || depth > 9) return
  if (Array.isArray(node)) {
    for (const x of node) collectDailyCards(x, out, depth + 1)
    return
  }
  if (Number(node.subtype ?? node.sub_type ?? node.SubType ?? 0) === 510) {
    const direct = [node.disstid, node.id, node.content_id, node.tid]
      .map(v => String(v ?? ''))
      .find(v => /^\d{6,}$/.test(v))
    if (direct) {
      out.push({ id: direct, time: cardTime(node) })
    } else {
      const jump = String(node.jump_url ?? node.jumpUrl ?? node.scheme ?? '')
      const m = jump.match(/(?:disstid=|\/playlist\/)(\d{5,})/)
      if (m) out.push({ id: m[1], time: cardTime(node) })
    }
  }
  for (const v of Object.values(node)) {
    if (v && typeof v === 'object') collectDailyCards(v, out, depth + 1)
  }
}

/**
 * 从推荐 feed 里挑出「每日 30 首」那张卡片的 id。
 *
 * feed 是「货架 → 卡位 → 卡片」三层，字段名在不同版本里飘过，所以按语义找：
 * `subtype === 510` 就是日推卡，id 是纯数字，或者藏在 `jump_url` 的
 * `disstid=` / `/playlist/` 后面。找不到就回 null——宁可这一块不显示，
 * 也不要拿别的卡片（比如「猜你喜欢」）冒充每日推荐。
 *
 * **必须校验 `time`**：客户端会缓存上一屏 feed，隔夜时那张 510 卡还是昨天的，
 * 而 disstid 每天换一个——直接取第一张就是把昨天的 30 首当成今天的。
 * 一张当天的都没有时退回第一张（有昨天那份也比整块消失强，且这是接口真的没生成）。
 */
function pickDailyId(node: any): string | null {
  const cards: DailyCard[] = []
  collectDailyCards(node, cards, 0)
  if (!cards.length) return null
  const dayStart = shanghaiDayStart()
  const fresh = cards.find(c => c.time >= dayStart)
  return (fresh ?? cards[0]).id
}

export function createTxApi(client: HttpClient): PlatformApi {
  return {
    source: 'tx',
    supportsSearch: true,
    supportsPlaylistSearch: true,
    supportsPlaylistDetail: true,
    supportsLyric: true,

    async search(keyword, page, limit): Promise<SearchResult> {
      /*
       * QQ 搜索现在有三条线并行：
       *   1. 官方 musicu GET（正常时段最全，但匿名 IP 经常被风控 2001）；
       *   2. api.vkeys.cn 的 QQ 搜索（被风控时仍返回 20~30 首完整结果 + 封面）；
       *   3. smartbox 手机站联想（只有 4 首且没有专辑封面，仅最后兜底）。
       * 以前只有 1 和 3：1 被 2001 风控后就掉到 3，用户看到的就是「QQ 只搜出
       * 四五首且全没封面」。现在 1、2 谁先给出非空列表用谁，都失败才退 3。
       */
      const n = Math.min(Math.max(limit || 20, 1), 30)
      const p = Math.max(1, page)
      const primaryTask = (async (): Promise<SearchResult> => {
        let primaryErr: unknown = null
        const payload = {
          comm: { ct: '19', cv: '1859', uin: '0' },
          req: {
            module: 'music.search.SearchCgiService',
            method: 'DoSearchForQQMusicDesktop',
            param: { grp: 1, num_per_page: n, page_num: p, query: keyword, search_type: 0 },
          },
        }
        const url = `${MUSICU}?data=${encodeURIComponent(JSON.stringify(payload))}`
        for (let attempt = 0; attempt < 2; attempt++) {
          if (attempt > 0) await sleep(320)
          try {
            const j = await getJson(client, url, { headers: HEADERS, timeout: 4_000, retry: 0 })
            const sub = j?.req ?? {}
            const code = Number(sub?.code ?? 0)
            const raw = sub?.data?.body?.song?.list
            if (code === 0 && Array.isArray(raw) && raw.length) {
              const list: SearchSong[] = raw.map(normalize)
              const total = Number(sub?.data?.meta?.sum ?? list.length) || list.length
              return { list, total, source: 'tx' }
            }
            primaryErr = new Error(code ? `QQ 搜索失败（code ${code}）` : 'QQ 搜索返回空结果')
          } catch (e) {
            primaryErr = e
          }
        }
        throw primaryErr instanceof Error ? primaryErr : new Error(String(primaryErr || 'QQ 搜索失败'))
      })()
      const backupTask = vkeysSearch(client, keyword, p, n)
      const smartTask = smartboxSongs(client, keyword).catch(() => [] as SearchSong[])
      try {
        return await Promise.any([primaryTask, backupTask])
      } catch (e) {
        const errs = ((e as AggregateError)?.errors ?? [e]) as unknown[]
        const fullErr = errs.map(x => (x instanceof Error ? x.message : String(x))).filter(Boolean).join('；')
        const list = await smartTask
        if (list.length) return { list, total: list.length, source: 'tx' }
        throw new Error(fullErr || 'QQ 搜索失败')
      }
    },

    /**
     * 搜索联想：走手机站 `smartbox_new`（QQ 搜索框自己的补全接口），
     * 一次 80~200ms，比拿完整搜索接口当联想快一个数量级，也不会 500。
     * `itemlist` 只有 `id/mid/name/singer`，拼成 SearchSong 形状给 UI 复用。
     */
    async suggest(keyword) {
      return smartboxSongs(client, keyword)
    },

    async searchPlaylist(keyword, page, limit): Promise<PlaylistSearchResult> {
      const data = await musicu(client, {
        num_per_page: limit,
        page_num: page,
        query: keyword,
        search_type: 3,
      })
      const list: PlaylistSearchItem[] = (data?.body?.songlist?.list ?? []).map((p: any) => ({
        id: String(p.dissid ?? p.content_id ?? ''),
        source: 'tx' as const,
        name: clean(p.dissname),
        cover: p.imgurl ? String(p.imgurl).replace(/^http:\/\//, 'https://') : undefined,
        creator: clean(p.creator?.name),
        songCount: Number(p.song_count ?? 0),
        playCount: Number(p.listennum ?? 0),
        detailSupported: true,
      }))
      return { list, total: Number(data?.meta?.sum ?? list.length), source: 'tx' }
    },

    /**
     * 热门歌单：`fcg_get_diss_by_tag.fcg`（网页版「分类歌单」列表，匿名可用）。
     *
     * `categoryId=10000000` 是「全部」，`sortId=5` 是按热度排——
     * 这就是 QQ 音乐网页上「推荐歌单」那一屏的数据。
     * 注意 `ein` 是**闭区间**（sin=0&ein=5 给 5 条），所以页码换算要 -1；
     * 写成 `sin + n` 会把下一条也带进来，翻页时首尾重复一条。
     */
    async getHotPlaylists(page, limit): Promise<HotPlaylistResult> {
      const n = Math.min(Math.max(limit || 24, 1), 30)
      const sin = (Math.max(1, page) - 1) * n
      const j = await getJson(client,
        `https://c.y.qq.com/splcloud/fcgi-bin/fcg_get_diss_by_tag.fcg?picmid=1&rnd=0.1`
        + `&g_tk=5381&loginUin=0&hostUin=0&format=json&inCharset=utf8&outCharset=utf-8&notice=0`
        + `&platform=yqq.json&needNewCode=0&categoryId=10000000&sortId=5`
        + `&sin=${sin}&ein=${sin + n - 1}`,
        /* 超时 15s、单次不重试：慢网时重试由页面按「条数减半」再发，见广场页 */
        { headers: HEADERS, timeout: 15_000, retry: 0 })
      const list: HotPlaylistItem[] = (j?.data?.list ?? []).map((p: any) => ({
        id: String(p.dissid ?? ''),
        source: 'tx' as const,
        name: clean(p.dissname),
        cover: p.imgurl ? String(p.imgurl).replace(/^http:\/\//, 'https://') : undefined,
        creator: clean(p.creator?.name),
        songCount: Number(p.song_count ?? 0),
        playCount: Number(p.listennum ?? 0),
        detailSupported: true,
        intro: clean(p.introduction) || undefined,
      }))
      const sum = Number(j?.data?.sum ?? 0)
      return { list, hasMore: sum ? sin + list.length < sum : list.length >= n, source: 'tx' }
    },

    /**
     * 全部排行榜：`musicu` 的 `musicToplist.ToplistInfoServer.GetAll`。
     *
     * QQ 网页「排行榜」那一屏就是它，**不分页、一次给完 4 组 30 个榜**
     * （巅峰榜 6 / 地区榜 9 / 特色榜 11 / 全球榜 4）。这里是匿名可用的，
     * 不像 `DoSearchForQQMusicDesktop` 那样会 2001 限流——所以别跟着搜索走那套冷却，
     * 也不要把它塞进 `musicu()` 那个带节流的封装（那个是给歌单搜索用的）。
     *
     * `intro` 里带 `<br>`，卡片上是纯文本，先把标签换成空格再 clean。
     */
    async getRanklists(): Promise<RankListResult> {
      const j = await postJson(client, MUSICU, {
        comm: { ct: 24, cv: 0 },
        topList: { module: 'musicToplist.ToplistInfoServer', method: 'GetAll', param: {} },
      }, { headers: HEADERS })
      const groups: any[] = j?.topList?.data?.group ?? []
      const list: RankListItem[] = []
      for (const g of groups) {
        const group = clean(g?.groupName) || undefined
        for (const t of g?.toplist ?? []) {
          if (t?.topId == null) continue
          list.push({
            id: asRankId(t.topId),
            source: 'tx' as const,
            name: clean(t.title),
            cover: https(t.headPicUrl ?? t.mbHeadPicUrl),
            intro: clean(String(t.intro ?? '').replace(/<[^>]+>/g, ' ')) || clean(t.updateTips) || undefined,
            group,
            songCount: Number(t.totalNum ?? 0) || undefined,
            playCount: Number(t.listenNum ?? 0) || undefined,
          })
        }
      }
      return { list, source: 'tx' }
    },

    /**
     * 当前登录的账号。
     *
     * 走网页版资料页 `fcg_get_profile_homepage`——**不用 `musicu`**：
     * `musicu` 的 `GetLoginUserInfo` 拿到的 `info.nick` 是同一份，但那个域名
     * 匿名态限流极狠（见文件头注释），而资料卡是每次进「我的」都刷的，
     * 不该去挤那条已经被搜索占着的道。
     *
     * `cid=205360838` 是 QQ 空间资料的固定站点号，`g_tk` 用票据算，和列歌单同一套。
     */
    async getAccount() {
      const a = authOf(client)
      if (!a) return null
      const j = await getJson(client,
        `https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?cid=205360838`
        + `&userid=${a.uin}&reqfrom=1&g_tk=${gtkOf(a.key)}&format=json`,
        { headers: HEADERS, retry: 0 })
      const c = j?.data?.creator
      /*
       * `code !== 0` 是**接口层面**的问题（票据过期 / 风控 / 域名抽风），
       * 不是「没登录」——这种时候必须抛出去，让上层记成 `unknown`。
       * 直接 `return null` 会被当成「平台说没登录」，把人家的登录态清掉。
       */
      if (Number(j?.code ?? -1) !== 0) throw new Error(`QQ 资料接口 code=${j?.code ?? '?'}`)
      if (!c) return null
      /*
       * 昵称**照平台原样给**。
       *
       * 有人就是故意把昵称设成全透明字符（`ㅤ` / `U+3164`，本机这个号就是），
       * 在 QQ 音乐里看上去就是一片空白。以前这里走 `nicknameText()` 把不可见字符
       * 全剔掉，于是回落成「QQ音乐用户 541540」这种编出来的名字——用户一对
       * 客户端就以为「你登错号了」。所以这里只做 `clean()`（去转义、收空白），
       * 不可见字符留着；只有真的一个字都没有（空串）才走兜底。
       */
      const nick = clean(c.nick) || clean(c.name)
      return {
        userId: a.uin,
        nickname: nick || `QQ音乐用户 ${a.uin.slice(-6)}`,
        avatar: https(c.headpic),
      }
    },

    /**
     * 我的歌单（登录态）。
     *
     * 走网页版「我的歌单」那条老接口 `fcg_user_created_diss`：按 uin 直接列，
     * 返回 `data.disslist[]`（`diss_name` / `diss_cover` / `song_cnt` / `listen_num` / `tid`）。
     * `tid` 才是 `getPlaylistDetail` 认的 disstid；`dirid` 是内部编号，
     * 205 = QQ 空间背景音乐（不是用户歌单，要滤掉），1 = 默认收藏「我喜欢」。
     *
     * 拿不到（没登录 / 票据过期 / 接口改了）返回 `null`：UI 据此隐藏这一段，
     * 而不是显示一个空壳区块。
     */
    async getUserPlaylists(): Promise<HotPlaylistResult | null> {
      const a = authOf(client)
      if (!a) return null
      const j = await getJson(client,
        `https://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss?hostuin=${a.uin}&sin=0&size=100`
        + `&format=json&g_tk=${gtkOf(a.key)}&loginUin=${a.uin}&platform=yqq.json&hostUin=0`
        + `&notice=0&needNewCode=0`,
        { headers: HEADERS, retry: 0 })
      if (Number(j?.code ?? 0) !== 0) return null
      const list: HotPlaylistItem[] = (j?.data?.disslist ?? [])
        .filter((p: any) => Number(p?.dirid) !== 205)
        .map((p: any) => ({
          id: String(p?.tid || p?.dirid || ''),
          source: 'tx' as const,
          name: clean(p?.diss_name),
          cover: https(p?.diss_cover),
          songCount: Number(p?.song_cnt ?? 0),
          playCount: Number(p?.listen_num ?? 0),
          detailSupported: true,
        }))
        .filter((p: HotPlaylistItem) => p.id && p.name)
      return list.length ? { list, hasMore: false, source: 'tx' } : null
    },

    /**
     * 每日推荐（登录态）。
     *
     * 两步：
     *   1. `RecommendFeed/get_recommend_feed` 拿一屏卡片，找到 `subtype: 510`
     *      的那张「每日 30 首」（id 每天换一个）；
     *   2. `DissInfo/CgiGetDiss` 按那个 id 把歌取回来。
     *
     * 匿名调用这一步只会回空 shelf（实测 v_shelf 里没有任何卡片），
     * 所以必须带 `comm.uin/authst`。任何一步拿不到就抛错，
     * 由上层（desktop 的 `dailyRecommend`）退回「今天的热门歌单」，
     * 不在这里编一份假推荐。
     */
    async getDailyRecommend(): Promise<PlaylistDetail> {
      const a = authOf(client)
      if (!a) throw new Error('QQ 音乐的每日推荐要登录后才能看')
      const comm = authComm(a)
      const feed = await postJson(client, MUSICU, {
        comm,
        req_0: {
          module: 'music.recommend.RecommendFeed',
          method: 'get_recommend_feed',
          param: { direction: 0, page: 1, v_cache: [], v_uniq: [], s_num: 0 },
        },
      }, { headers: HEADERS })
      const id = pickDailyId(feed?.req_0?.data)
      if (!id) throw new Error('QQ 音乐今天的推荐还没生成')

      const j = await postJson(client, MUSICU, {
        comm,
        req_0: {
          module: 'music.srfDissInfo.DissInfo',
          method: 'CgiGetDiss',
          /*
           * `disstid` 必须是**数字**，传字符串会回 `code:10004`（参数错误），
           * 一首歌都拿不到。`pickDailyId` 是拿 `String()` 拼出来的（判断纯数字用的），
           * 这里必须转回 Number——实测传 "6918995849" 失败、传 6918995849 拿到 30 首。
           */
          param: { disstid: Number(id), dirid: 0, tag: true, song_begin: 0, song_num: 100, userinfo: true, orderlist: true },
        },
      }, { headers: HEADERS })
      const d = j?.req_0?.data
      // 新版接口把每首歌包一层 `track`，老格式是扁平的，两种都吃
      const songs: SearchSong[] = (d?.songlist ?? [])
        .map((x: any) => x?.track ?? x)
        .filter((x: any) => x?.mid || x?.songmid)
        .map(normalize)
      if (!songs.length) throw new Error('QQ 音乐今天没有推荐内容')
      return {
        id: `daily:tx:${id}`,
        source: 'tx',
        name: '每日推荐 · QQ 音乐',
        cover: songs[0]?.img,
        songCount: songs.length,
        songs,
        total: songs.length,
        hasMore: false,
      }
    },

    async getPlaylistDetail(id, page = 1, limit = 300): Promise<PlaylistDetail> {
      if (isRankId(id)) return rankSongs(client, rankRawId(id), page, limit)
      // 一次给全量（歌单最多几千首，这一个接口就能拿完）
      // 注意：musicu 的 `PlaylistInfoServer.GetDetail` 匿名态一律 code 500003，只有这个老 fcg 能用；
      // 私有/已删歌单会回 `{code:0, subcode:4000, msg:'check privacy error!'}`，必须抛出来而不是当空歌单。
      //
      // 2026-11-26 实测：**登录用户自己的歌单匿名打开也一律回 privacy error**——
      // QQ 收紧了这个老接口的匿名访问（列歌单那条 `fcg_user_created_diss` 一直
      // 是带票据的，所以列表能看到、点开全报私密）。修法和网页版 y.qq.com 对齐：
      // 有登录态就带 `loginUin=<uin>` + 票据算出的 `g_tk`（cookie 由宿主按域名
      // 自动附上）；没登录保持匿名参数，只能开公开歌单。
      const a = authOf(client)
      const authQ = a
        ? `&g_tk=${gtkOf(a.key)}&loginUin=${a.uin}&hostUin=0`
        : `&g_tk=5381&loginUin=0&hostUin=0`
      const j = await getJson(client,
        `https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0`
        + `&disstid=${encodeURIComponent(id)}&format=json${authQ}`
        + `&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0`,
        { headers: HEADERS })
      const cd = j?.cdlist?.[0]
      if (!cd) {
        throw new Error(j?.msg === 'check privacy error!'
          ? (a ? '该歌单已被设为私密' : '该歌单已被设为私密（登录 QQ 音乐账号后可打开自己的歌单）')
          : `歌单不存在或已下架（${j?.code ?? '?'}）`)
      }
      const songs: SearchSong[] = (cd.songlist ?? []).map(normalize)
      return {
        id: String(cd.disstid ?? id),
        source: 'tx',
        name: clean(cd.dissname),
        cover: cd.logo ? String(cd.logo).replace(/^http:\/\//, 'https://') : undefined,
        creator: clean(cd.nickname),
        songCount: Number(cd.total_song_num ?? songs.length),
        songs,
        total: songs.length,
        hasMore: false,
      }
    },

    async getLyric(songmid, id, raw) {
      const meta = raw as Record<string, unknown> | undefined
      const songId = [meta?.songId, meta?.songid, meta?.id, id, songmid]
        .map(v => String(v ?? '').trim()).find(v => /^\d+$/.test(v) && Number(v) > 0)
      const result = await postJson(client, MUSICU, {
        comm: { format: 'json', ct: 24, cv: 0 },
        req_1: {
          module: 'music.musichallSong.PlayLyricInfo', method: 'GetPlayLyricInfo',
          param: {
            ...(songId ? { songId: Number(songId) } : { songMid: songmid }),
            qrc: 1, qrc_t: 0, lrc_t: 0, trans: 1, trans_t: 0, crypt: 0, type: 1,
          },
        },
      }, { headers: HEADERS, timeout: 2200, retry: 0 }).catch(() => null)
      const reply = result?.req_1
      if (Number(result?.code ?? 0) === 0 && Number(reply?.code ?? 0) === 0 && reply?.data) {
        const data = reply.data
        const body = qrcText(lyricText(data.lyric))
        const words = wordLrc(qrcText(lyricText(data.qrc)), 'qrc') || wordLrc(body, 'qrc')
        // 有些响应在同一字段直接降为 LRC，无须再请求旧接口。
        if (words || /^\s*\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\].*\S/m.test(body)) {
          return { lyric: words || body, tlyric: qrcText(lyricText(data.trans)) }
        }
      }
      // 这个接口回的是 JSON，但 lyric 字段里是转义过的 LRC
      const text = await getText(client,
        `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?format=json&nobase64=1`
        + `&songmid=${encodeURIComponent(songmid)}&g_tk=5381&loginUin=0&hostUin=0`
        + `&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0`,
        { headers: { ...HEADERS, Referer: 'https://y.qq.com/portal/player.html' }, timeout: 4500, retry: 0 })
      let j: any = null
      try { j = JSON.parse(text) } catch { j = null }
      const unescapeLrc = (s: string) => s
        .replace(/&#58;/g, ':').replace(/&#10;/g, '\n').replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      return {
        lyric: j?.lyric ? unescapeLrc(String(j.lyric)) : '',
        tlyric: j?.trans ? unescapeLrc(String(j.trans)) : '',
      }
    },

    async getPic(song) {
      return song.img ?? ''
    },

    /**
     * 评论。
     *
     * `topid` 要的是**数字 songid**（不是 songmid 那串 mid）——搜索结果里
     * `raw.songId` 就是这个数，所以取它；没有就退回 id（mid 传进去会拿到空列表）。
     *
     * **洛雪歌单（lxmc）的坑**（2026-12-20 实锤，抽样 12 首 QQ 歌评论全部 0 条）：
     * `raw.songId` 存的是 `meta.songId`，对 QQ 来说那其实是 **songmid**
     * （如 `0039MnYb0qxYhV`），真正的数字 id 在 `raw.id`（如 97773）。旧代码按
     * `raw.songId ?? raw.songid ?? raw.id` 先取到 mid 就发了请求，接口只回空列表。
     * 现在按「是不是纯数字」挑，真的只有 mid 时再向 QQ 查一次数字 id。
     *
     * `cmd=6` 是热评、`cmd=8` 是最新。首屏给热评更有内容感，翻页时再切最新。
     */
    async getComments(song, page = 1, limit = 20): Promise<CommentPage> {
      const raw = song.raw as any
      const numeric = (...vals: unknown[]): string => {
        for (const v of vals) {
          const s = v == null ? '' : String(v).trim()
          if (/^\d+$/.test(s)) return s
        }
        return ''
      }
      let topid = numeric(raw?.songId, raw?.songid, raw?.id, song.id)
      if (!topid) {
        const mid = String(raw?.songmid ?? raw?.mid ?? song.songmid ?? song.id ?? '').trim()
        if (mid) {
          try {
            const d = await postJson(client, MUSICU, {
              comm: { ct: '24', cv: '0', uin: '0', format: 'json' },
              req_1: {
                method: 'get_song_detail',
                module: 'music.pf_song_detail_svr',
                param: { song_mid: mid },
              },
            }, { headers: HEADERS, timeout: 6_000 })
            const id = d?.req_1?.data?.track_info?.id
            if (id != null && /^\d+$/.test(String(id).trim())) topid = String(id).trim()
          } catch { /* 查不到就落到下面明确报错，别静默当「没有评论」 */ }
        }
      }
      if (!topid) throw new Error('这条 QQ 音乐记录缺少数字 songid，取不到评论')
      const j = await getJson(client,
        `https://c.y.qq.com/base/fcgi-bin/fcg_global_comment_h5.fcg?g_tk=5381&loginUin=0&hostUin=0`
        + `&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0`
        + `&cid=205360772&reqtype=2&biztype=1&topid=${encodeURIComponent(topid)}`
        + `&cmd=${page === 1 ? 6 : 8}&needmusiccrit=0&pagenum=${page - 1}&pagesize=${limit}`,
        { headers: HEADERS })
      const c = j?.comment ?? {}
      const list: SongComment[] = (c?.commentlist ?? []).map(toComment)
      const total = Number(c?.commenttotal ?? 0) || list.length
      return {
        list,
        total,
        hasMore: (page - 1) * limit + list.length < total,
        // QQ 的热评混在同一个列表里（`is_hot` 标记），不再单独拆一组
      }
    },
  }
}
