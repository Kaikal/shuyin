/**
 * 播放历史（最近播放）。
 *
 * 结构和 favTracks 一致：存**记录**而不是 id——在线曲目重启后不在曲库里，
 * 光存 id 的话整张表都是空的；存下歌名/歌手/封面，断网也能画出来、
 * 点播放时再出网取链（同 favTracks.ts 头部那段的理由，不复述）。
 *
 * 规则：
 *   · 一首歌每次「真正开始播」记一次，同一首只留最新一条（挪到最前）；
 *   · 上限 200 条——历史只服务「找回来放过的歌」，再多没有检索价值，
 *     一条记录几百字节，200 条对 settings 落盘毫无压力；
 *   · 倒序存（最新的在最前），展示不用再 reverse。
 */
import { useCallback, useEffect, useState } from 'react'
import type { LocalTrack } from '@shuyin/core'
import { bridge } from './bridge'
import { KEYS, settings } from './settings'
import { favRecOf, type FavRec } from './favTracks'

const MAX = 200

/** 进程内缓存：与 favTracks 同一套 read-once + 订阅模式 */
let cache: FavRec[] | null = null
let loading: Promise<FavRec[]> | null = null
const subs = new Set<(v: FavRec[]) => void>()

function normalize(raw: unknown): FavRec[] {
  if (!Array.isArray(raw)) return []
  const out: FavRec[] = []
  for (const v of raw) {
    if (v && typeof v === 'object' && typeof (v as FavRec).id === 'string') {
      out.push({ ...(v as FavRec), at: (v as FavRec).at ?? 0 })
    }
  }
  return out
}

async function load(): Promise<FavRec[]> {
  if (cache) return cache
  if (!loading) {
    loading = settings.get<unknown>(KEYS.playHistory)
      .then(v => normalize(v))
      .catch(() => [])
      .then(v => { cache = v; loading = null; return v })
  }
  return loading
}

function publish(next: FavRec[]) {
  cache = next
  for (const fn of subs) fn(next)
  void settings.set(KEYS.playHistory, next)
}

/**
 * 记一次播放：同一首挪到最前并刷新时间，没有就插到最前，超出上限裁掉尾部。
 */
export async function recordHistory(t: LocalTrack | FavRec): Promise<void> {
  const rec: FavRec = 'path' in t ? favRecOf(t) : t
  const cur = [...(await load())]
  const i = cur.findIndex(x => x.id === rec.id)
  if (i >= 0) cur.splice(i, 1)
  cur.unshift({ ...rec, at: Date.now() })
  publish(cur.length > MAX ? cur.slice(0, MAX) : cur)
}

/** 清空历史（设置里有入口还是页面上有按钮，由 UI 决定；这里只管数据） */
export async function clearHistory(): Promise<void> {
  publish([])
}

/** 播放记录 → 可播放的 LocalTrack 列表（记录本身已是最前最新） */
export function historyTracksOf(recs: FavRec[], library: LocalTrack[]): LocalTrack[] {
  const byId = new Map(library.map(t => [t.id, t]))
  const out: LocalTrack[] = []
  for (const r of recs) {
    const local = byId.get(r.id)
    if (local) { out.push(local); continue }
    if (!r.id.startsWith('online:')) continue
    out.push({
      id: r.id,
      path: '',
      title: r.name ?? '未知曲目',
      artist: r.artist ?? '',
      album: r.album ?? '',
      duration: r.duration ?? 0,
      format: 'mp3',
      bitrate: null,
      sampleRate: null,
      cover: r.img ?? null,
      mtime: 0,
      size: 0,
    })
  }
  return out
}

/**
 * 把**原生**攒下的后台播放记录并进来。
 *
 * 为什么需要：iOS 后台会把 WebView 冻住，上面那条 effect（`snapshot.playing`
 * 变了才记）一行都跑不了——2026-12-09 的日志里 JS trace 断 39 分钟、
 * 原生 `pos=` 一秒没断，用户看到的是「后台连放一路，历史里一首没有」。
 * 原生在「真的出声」那一刻往 `history-pending.jsonl` 记了一份，这里取走合并。
 *
 * 合并规则和 `recordHistory` 一致：按 id 去重，`at` 新的赢；空字段不覆盖旧值
 * （原生那份没有专辑/封面很常见）。文件已经被原生删掉，失败就是「没有待办」。
 */
export async function mergeNativePending(): Promise<void> {
  if (!bridge.isTauri) return
  let raw: unknown
  try {
    raw = await bridge.historyTakePending()
  } catch {
    return
  }
  if (!Array.isArray(raw) || raw.length === 0) return
  const cur = [...(await load())]
  const byId = new Map<string, FavRec>()
  for (const r of cur) byId.set(r.id, r)
  let dirty = false
  for (const v of raw) {
    if (!v || typeof v !== 'object') continue
    const rec = v as FavRec
    if (typeof rec.id !== 'string' || !rec.id) continue
    const at = typeof rec.at === 'number' && rec.at > 0 ? rec.at : Date.now()
    const old = byId.get(rec.id)
    if (!old) {
      byId.set(rec.id, { ...rec, at })
      dirty = true
      continue
    }
    if ((old.at ?? 0) >= at) continue
    /* 原生那份可能缺字段：非空才覆盖，别把前端记的好数据抹成空 */
    const merged: FavRec = { ...old, at }
    if (rec.name) merged.name = rec.name
    if (rec.artist) merged.artist = rec.artist
    if (rec.album) merged.album = rec.album
    if (rec.img) merged.img = rec.img
    if (rec.source) merged.source = rec.source
    if (typeof rec.duration === 'number' && rec.duration > 0) merged.duration = rec.duration
    byId.set(rec.id, merged)
    dirty = true
  }
  if (!dirty) return
  const next = [...byId.values()].sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
  publish(next.length > MAX ? next.slice(0, MAX) : next)
}

/**
 * 回到前台就把待办并进来。
 *
 * 挂一次模块级监听即可：`useHistory` 可能没挂载（用户没进「最近播放」），
 * 但历史本身要在后台播放之后自动补齐。
 */
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void mergeNativePending()
  })
}

/** 播放历史（订阅式，多组件共享同一份缓存） */
export function useHistory() {
  const [list, setList] = useState<FavRec[]>(() => cache ?? [])

  useEffect(() => {
    let alive = true
    /* 先把原生那份待办并进来，再交给界面（冷启动不走 visibilitychange） */
    void mergeNativePending().then(() => load()).then(v => { if (alive) setList(v) })
    const fn = (v: FavRec[]) => setList(v)
    subs.add(fn)
    return () => { alive = false; subs.delete(fn) }
  }, [])

  const clear = useCallback(async () => { await clearHistory() }, [])

  return {
    /** 播放历史（最新的在最前） */
    list,
    clear,
  }
}
