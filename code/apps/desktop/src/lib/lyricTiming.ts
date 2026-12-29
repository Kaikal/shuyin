import type { LyricsDoc } from '@shuyin/core'

/** 时间微调跟随实际音频版本和歌词时间轴。换源、逐行升级为逐字后不沿用旧偏移。 */
export function lyricTimingKey(audioId: string | null, doc: LyricsDoc | null) {
  if (!audioId || !doc?.lines.length || doc.lines[0].time < 0) return ''
  const { lines } = doc
  return JSON.stringify([audioId, doc.provider ?? doc.source, lines.some(l => l.words?.length),
    lines.length, lines[0].time, lines[lines.length - 1].time])
}

export const MAX_LEAD_MS = 5000

export function clampLyricLead(ms: number) {
  return Number.isFinite(ms) ? Math.max(-MAX_LEAD_MS, Math.min(MAX_LEAD_MS, Math.round(ms))) : 0
}

/** 正值表示提前。只移动显示副本，原始文本、离线缓存和导出文件不受影响。 */
export function withLyricLead(doc: LyricsDoc | null, ms: number): LyricsDoc | null {
  if (!doc || !ms || !doc.lines.length || doc.lines[0].time < 0) return doc
  const shift = (t: number) => Math.max(0, t - ms / 1000)
  return {
    ...doc,
    lines: doc.lines.map(line => ({
      ...line, time: shift(line.time),
      words: line.words?.map(word => ({
        ...word, start: shift(word.start), end: word.end == null ? undefined : shift(word.end),
      })),
    })),
  }
}
