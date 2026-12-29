import { b64decodeUtf8, lyricStamp } from './http'

/** 只接收可读文本或其 UTF-8 Base64。受保护的二进制响应留给普通歌词接口兜底。 */
export function lyricText(input: unknown): string {
  if (typeof input !== 'string') return ''
  const raw = input.trim()
  const text = /^[\[<]/.test(raw) ? raw : b64decodeUtf8(raw).trim()
  return /^[\[<]/.test(text) && !/[\0\uFFFD]/.test(text) ? text.replace(/\r\n?/g, '\n') : ''
}

/** 只提取歌词属性，不把服务端 XML 当 HTML 渲染。 */
export function qrcText(text: string): string {
  const body = text.startsWith('<') ? /\bLyricContent\s*=\s*"([^"]*)"/i.exec(text)?.[1] : text
  return (body ?? '').replace(/&#(?:10|x0?a);/gi, '\n').replace(/&#(?:13|x0?d);/gi, '\r')
    .replace(/&#58;/g, ':').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}

/** 行头都是 [起始毫秒,持续毫秒]。KRC、旧版 K 使用相对时间，QRC 把时间放在词后。 */
export function wordLrc(raw: unknown, format: 'krc' | 'qrc' | 'yrc' | 'k'): string {
  if (typeof raw !== 'string') return ''
  const tags = format === 'krc' ? /<(\d+),(\d+),\d+>/g : /\((\d+),(\d+)(?:,\d+)?\)/g
  const suffix = format === 'qrc'
  const lines: string[] = []
  for (const line of raw.split(/\r\n?|\n/)) {
    const row = /^\[(\d+),(\d+)\](.*)$/.exec(line.trim())
    if (!row || !row[3].trim()) continue
    const base = Number(row[1])
    const limit = base + Number(row[2])
    const content = row[3]
    const wy = format === 'yrc' || format === 'k'
    const parts = [...content.matchAll(tags)]
    if (!parts.length || !(limit > base && limit < 60_000_000)) return ''
    const after = (i: number) => parts[i].index! + parts[i][0].length
    if (suffix ? after(parts.length - 1) !== content.length : parts[0].index !== 0) return ''
    const offset = format === 'krc' || format === 'k' ? base : 0
    const times = parts.map(m => Number(m[1]) + offset)
    let body = ''
    for (let i = 0; i < parts.length; i++) {
      const start = times[i]
      // 网易云部分标点的时长为零，末字也可能越过行头给出的估计时长。
      const end = Math.min(start + Number(parts[i][2]), times[i + 1] ?? (wy ? Infinity : limit))
      if (start < base || end < start || end >= 60_000_000 || (!wy && (start >= limit || end === start))) return ''
      const word = suffix
        ? content.slice(i ? after(i - 1) : 0, parts[i].index)
        : content.slice(after(i), parts[i + 1]?.index)
      if (/[<(]\d+,/.test(word)) return '' // 截断的标签不能当正文
      if (word) body += '<' + lyricStamp(start) + '>' + word + '<' + lyricStamp(end) + '>'
    }
    if (body) lines.push('[' + lyricStamp(base) + ']' + body)
  }
  if (!lines.length) return ''
  const offset = raw.match(/^\s*\[offset:\s*[+-]?\d+\s*\]/im)
  if (offset) lines.unshift(offset[0].trim())
  return lines.join('\n')
}
