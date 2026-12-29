import type { LocalTrack, LyricsDoc } from '@shuyin/core'
import type { SearchSong } from '@shuyin/lx-provider'
import { loadLyrics, searchOnlineLyrics } from './lyrics'
import { cachedLyric, cachedMatchedLyric, rememberLyric, rememberMatchedLyric } from './mediaCache'
import {
  alignedLyrics, ensureRegistry, isOnlineTrack, lyricSourceId, lyricTarget, onlineLyric, readOnlineLyric, type OnlineLyric,
} from './online'

const checked = new Map<string, number>()
const RECHECK_MS = 30 * 60_000
const empty: LyricsDoc = { source: 'none', plain: '', lines: [] }

/** 只让前台播放发起逐字升级。预告可读升级结果，但不为后续十几首同时搜遍所有平台。 */
export async function lyricsFor(
  track: LocalTrack,
  { retry = false, preview, active = () => true, prefetch = false, audio }: {
    audio?: SearchSong
    retry?: boolean
    preview?: (doc: LyricsDoc) => void
    active?: () => boolean
    prefetch?: boolean
  } = {},
): Promise<LyricsDoc> {
  if (!isOnlineTrack(track)) return loadLyrics(track, { retry })
  const id = lyricSourceId(track.id, audio)
  const current = () => active() && id === lyricSourceId(track.id, audio)
  await ensureRegistry()
  if (!current()) return empty
  const song = lyricTarget(track, audio)
  if (!song) return empty
  const version = JSON.stringify([id, song.songmid, song.name, song.singer, song.interval, song.albumName])
  const [saved, match] = await Promise.all([
    cachedLyric(id).catch(() => null),
    cachedMatchedLyric(id, version).catch(() => null),
  ])
  if (!current()) return empty
  const original = saved ? readOnlineLyric(saved, id, true) : null
  const alternate = match ? readOnlineLyric(match.text, match.sourceId, false) : null
  let cached = original
  if (original?.timing !== 'words' && alternate?.timing === 'words' && alignedLyrics(original, alternate, song.interval)) {
    cached = alternate
  }
  if (cached) {
    if (prefetch || (!retry && (original?.timing === 'words' || (checked.get(version) ?? 0) > Date.now()))) {
      return cached.doc
    }
    preview?.(cached.doc)
  }

  const onOwn = (own: OnlineLyric) => {
    if (!current()) return
    if (cached && !cached.exact && !alignedLyrics(own, cached, song.interval)) cached = null
    // 重新加载也不允许用低精度或空响应覆盖离线可用的时间轴。
    if (original?.timing === 'words' && own.timing !== 'words') return
    if (original?.timing === 'lines' && own.timing === 'plain') return
    if (own.text !== original?.text) void rememberLyric(id, own.text, !!original, current)
    if (own.timing !== 'words' && cached?.timing !== 'words' && own.text !== cached?.text) preview?.(own.doc)
  }
  const result = await onlineLyric(track, prefetch, { audio, active: current, cached: retry ? null : cached, onOwn })
  if (!current()) return empty
  if (!prefetch && (cached || result) && !(result && !result.exact && result.timing !== 'words')) {
    for (const [key, until] of checked) if (until <= Date.now()) checked.delete(key)
    checked.set(version, Date.now() + RECHECK_MS)
  }
  if (!result) {
    if (cached || prefetch) return cached?.doc ?? empty
    // 最末级的文本搜索也使用实际音源的元数据，不修改手动搜索的内存结果。
    const fallback = await searchOnlineLyrics({
      ...track, title: song.name, artist: song.singer.join(' / '), duration: song.interval, album: song.albumName,
    }).catch(() => null)
    return current() && fallback ? fallback : empty
  }
  if (cached?.timing === 'words' && (result.timing !== 'words' || (cached.exact && !result.exact))) return cached.doc
  if (cached?.timing === 'lines' && result.timing === 'plain') return cached.doc
  if (!result.exact && result.timing === 'words' && result !== cached) {
    void rememberMatchedLyric(id, version, result.sourceId, result.text, current)
  }
  return result.text === cached?.text && result.sourceId === cached.sourceId ? cached.doc : result.doc
}
