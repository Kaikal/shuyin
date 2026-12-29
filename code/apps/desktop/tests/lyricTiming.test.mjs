import assert from 'node:assert/strict'
import test from 'node:test'
import { parseLrc } from '../../../packages/core/src/index.ts'
import { indexAt, lineSpan, lyricProgress, lyricTimingLabel, wordPosition } from '../src/lib/smoothClock.ts'
import { displayLyrics } from '../src/lib/lyricScript.ts'
import { clampLyricLead, lyricTimingKey, withLyricLead } from '../src/lib/lyricTiming.ts'

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, actual + ' ≠ ' + expected)

test('估计的演唱时长只限制逐行染色，不跨下一句，也不改变实际逐字停顿', () => {
  const row = { time: 22.2, text: '甲乙丙丁戊己庚', estimatedDuration: 2.1 }
  near(lyricProgress(row, 23.25, 4.89), .5)
  assert.equal(lyricProgress(row, 25, 4.89), 1)
  near(lyricProgress(row, 22.7, 1), .5)
  const [words] = parseLrc('[00:01]<00:01>甲<00:05>')
  near(lyricProgress({ ...words, estimatedDuration: 1 }, 3, 5), .5)
})

test('微调只移动显示副本，字时刻和行首一起平移，换歌、换源或升级后不沿用', () => {
  const plain = '[00:00.10]<00:00.10>甲<00:01.20><00:02>乙<00:03>'
  const doc = { source: 'online', provider: 'QQ音乐', plain, lines: parseLrc(plain) }
  const early = withLyricLead(doc, 300)
  assert.equal(early.plain, plain)
  assert.equal(early.lines[0].time, 0)
  assert.equal(early.lines[0].words[0].start, 0)
  near(early.lines[0].words[0].end, .9)
  near(early.lines[0].words[1].start, 1.7)
  near(withLyricLead(doc, -200).lines[0].time, .3)
  assert.equal(withLyricLead(doc, 0), doc)
  assert.deepEqual(doc.lines, parseLrc(plain))
  assert.equal(clampLyricLead(Infinity), 0)
  assert.equal(clampLyricLead(-7000), -5000)
  const key = lyricTimingKey('a', doc)
  assert.notEqual(lyricTimingKey('b', doc), key)
  assert.notEqual(lyricTimingKey('a', { ...doc, provider: '网易云' }), key)
  assert.notEqual(lyricTimingKey('a', { ...doc, lines: parseLrc('[00:00.10]甲乙') }), key)
  assert.equal(lyricTimingKey('a', { ...doc, lines: [{ time: -1, text: '甲' }] }), '')
})

test('按当前行标明时间精度，缺少末字时间时快句不越过下一行', () => {
  const plain = '[00:01]<00:01>甲<00:01.90>乙\n[00:02]下一行'
  const doc = { source: 'online', lines: parseLrc(plain), plain }
  assert.equal(lyricTimingLabel(doc, 0), '在线歌词 · 逐字时间')
  assert.equal(lyricTimingLabel(doc, 1), '在线歌词 · 按行估算')
  near(lyricProgress(doc.lines[0], 1.95, 1), .75)
  assert.equal(lyricProgress(doc.lines[0], 2, 1), 1)
})

test('普通快句在下一句之前唱完，长间奏和最后一句有上限', () => {
  const [line] = parseLrc('[00:12.50]测试短句')
  const span = lineSpan(4, line.time, 13, 200)
  assert.equal(span, 0.5)
  assert.equal(lyricProgress(line, 12.75, span), 0.5)
  assert.equal(lyricProgress(line, 13, span), 1)
  assert.equal(lineSpan(4, 11, 40, 100), 4.8)
  assert.equal(lineSpan(4, 19, 0, 20), 1)
  assert.equal(lineSpan(4, 19, 0, 0), 2)
})

test('逐字进度遵守停顿和拖音，跳播可回退，按测量的实际宽度裁切', () => {
  const [line] = parseLrc('[00:10]<00:10.5>甲<00:11><00:12>AB<00:14>')
  assert.equal(line.text, '甲AB')
  for (const [time, expected] of [[10, 0], [10.75, .5], [11.5, 1], [12, 1], [13, 1.5], [15, 2], [10, 0]]) {
    near(wordPosition(line, time, 3), expected)
  }
  near(lyricProgress(line, 11.4, 3), 1 / 3)
  near(lyricProgress(line, 11.4, 3, [.4, 1]), .4)
  near(lyricProgress(line, 13, 3, [.4, 1]), .7)
  near(lyricProgress(line, 14, 3), 1)
})

test('多标签、全曲偏移、缺末尾标签和简繁转换都保留字时间', async () => {
  const plain = '[offset:+250]\n[00:01][00:05]<00:01>雲<00:01:50>🎵'
  const lines = parseLrc(plain)
  assert.deepEqual(lines.map(l => l.time), [.75, 4.75])
  assert.deepEqual(lines[1].words.map(w => [w.start, w.endIndex]), [[4.75, 1], [5.25, 3]])
  assert.equal(indexAt(lines, 4.73, 0), 0)
  assert.equal(wordPosition(lines[1], 6, 2), 1.5)
  const doc = await displayLyrics({ source: 'lrc', lines, plain }, 'simplified')
  assert.equal(doc.lines[1].text, '云🎵')
  assert.deepEqual(doc.lines[1].words, lines[1].words)
  assert.equal(doc.plain, plain)
})

test('时间倒序安全回退，保留尖括号正文；不把无歌词的空时间标签当文字', () => {
  const rows = parseLrc('[offset:-100]\n[00:01]<00:02>甲<00:01>乙 <live>\n[00:05]<00:05.01>')
  assert.deepEqual(rows, [{ time: 1.1, text: '甲乙 <live>' }])
})
