import { useCallback, useEffect, useState } from 'react'
import type { LyricsDoc } from '@shuyin/core'
import { displayLyrics, readLyricScript, type LyricScript } from './lyricScript'
import { KEYS, settings } from './settings'

/** 显示偏好独立于取词流程。切换简繁时只处理手里的原文。 */
export function useLyricDisplay(original: LyricsDoc | null) {
  const [preference, setPreference] = useState<LyricScript | null>(null)

  useEffect(() => {
    void settings.get(KEYS.lyricScript).then(saved => {
      // 存档异步读回时保留用户刚选的值。
      setPreference(current => current ?? readLyricScript(saved))
    })
  }, [])

  const setLyricScript = useCallback((script: LyricScript) => {
    setPreference(script)
    void settings.set(KEYS.lyricScript, script)
  }, [])

  const lyrics = useRenderedLyrics(original, preference)
  return { lyrics, lyricScript: preference ?? 'simplified', setLyricScript }
}

/** 主播放页和横滑预览共用。切歌、快速改设置时丢弃旧词典加载的结果。 */
export function useRenderedLyrics(original: LyricsDoc | null, preference: LyricScript | null) {
  const [rendered, setRendered] = useState<{
    source: LyricsDoc
    script: LyricScript
    doc: LyricsDoc
  } | null>(null)

  useEffect(() => {
    if (!original || !preference || preference === 'original') {
      setRendered(null)
      return
    }
    let active = true
    void displayLyrics(original, preference).catch(() => original).then(doc => {
      if (active) setRendered({ source: original, script: preference, doc })
    })
    return () => { active = false }
  }, [original, preference])

  if (preference === 'original') return original
  if (rendered?.source !== original || rendered.script !== preference) return null
  return rendered.doc
}
