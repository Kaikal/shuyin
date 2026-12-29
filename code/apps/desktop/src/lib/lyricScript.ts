import type { LyricsDoc } from '@shuyin/core'
import type { ConverterFunction } from 'opencc-js'

export const LYRIC_SCRIPTS = [
  { id: 'simplified', label: '简体' },
  { id: 'traditional', label: '繁体' },
  { id: 'original', label: '原文' },
] as const
export type LyricScript = typeof LYRIC_SCRIPTS[number]['id']

export function readLyricScript(value: unknown): LyricScript {
  return LYRIC_SCRIPTS.find(s => s.id === value)?.id ?? 'simplified'
}

// 按整份歌词判断，避免把日文歌中只含汉字的几句单独改掉。
const foreignScript = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const han = /\p{Script=Han}/u

export function shouldConvertLyrics(doc: LyricsDoc): boolean {
  return doc.lines.some(l => han.test(l.text)) && !doc.lines.some(l => foreignScript.test(l.text))
}

// 两个方向分开打包。简转繁的大词典仅在选中繁体且遇到中文歌词时初始化。
type Conversion = Exclude<LyricScript, 'original'>
const converters: Partial<Record<Conversion, Promise<ConverterFunction>>> = {}

async function getConverter(mode: Conversion): Promise<ConverterFunction> {
  return converters[mode] ??= (mode === 'simplified'
    ? import('opencc-js/t2cn').then(m => m.Converter({ from: 'tw', to: 'cn' }))
    : import('opencc-js/cn2t').then(m => m.Converter({ from: 'cn', to: 'tw' }))
  ).catch(error => {
    delete converters[mode]
    throw error
  })
}

/** 每次从原文生成显示副本。时间、行序和 plain 中的原始 LRC 保持不变。 */
export async function displayLyrics(doc: LyricsDoc, mode: LyricScript): Promise<LyricsDoc> {
  if (mode === 'original' || !shouldConvertLyrics(doc)) return doc
  const convert = await getConverter(mode)
  const lines = doc.lines.map(line => {
    const text = convert(line.text)
    if (!line.words || text.length === line.text.length) return { ...line, text }
    // 词组转换偶尔会增减字符，重算 DOM 边界并沿用原时间。
    const words = line.words.map(w => ({
      ...w, endIndex: Math.min(text.length, convert(line.text.slice(0, w.endIndex)).length),
    }))
    return { ...line, text, words }
  })
  return { ...doc, lines }
}
