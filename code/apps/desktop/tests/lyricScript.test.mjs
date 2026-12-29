// node --experimental-strip-types --test tests/lyricScript.test.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import { parseLrc, plainLyricLines } from '../../../packages/core/src/index.ts'
import { displayLyrics, readLyricScript } from '../src/lib/lyricScript.ts'

test('首次使用和旧版存档默认简体，能恢复三个选项', () => {
  for (const value of [null, undefined, false, '', 'unknown']) {
    assert.equal(readLyricScript(value), 'simplified')
  }
  for (const value of ['simplified', 'traditional', 'original']) {
    assert.equal(readLyricScript(value), value)
  }
})

test('已缓存的 LRC 可反复切换，保留多时间戳、顺序、相同首行和原始文本', async () => {
  const plain = '[ar:測試]\r\n[00:00.10]Intro\r\n[00:09.22][00:03.125]繁體測試\r\n[00:13]头发 123'
  const lines = parseLrc(plain)
  const raw = { source: 'online', plain, lines }
  const before = structuredClone(raw)
  const [simplified, traditional] = await Promise.all([
    displayLyrics(raw, 'simplified'),
    displayLyrics(raw, 'traditional'),
  ])
  for (const result of [simplified, traditional]) {
    assert.equal(result.plain, plain)
    assert.equal(result.source, 'online')
    assert.deepEqual(result.lines.map(l => l.time), [0.1, 3.125, 9.22, 13])
  }
  assert.deepEqual(simplified.lines.map(l => l.text), ['Intro', '繁体测试', '繁体测试', '头发 123'])
  assert.deepEqual(traditional.lines.map(l => l.text), ['Intro', '繁體測試', '繁體測試', '頭髮 123'])
  assert.equal(await displayLyrics(raw, 'original'), raw)
  assert.deepEqual(raw, before)
})

test('本地和内嵌纯文本歌词沿用负时间标记，保留英文、标点和表情', async () => {
  for (const source of ['lrc', 'embedded']) {
    const plain = '繁體 / Test 123 🎧\n雲端，測試！'
    const raw = { source, plain, lines: plainLyricLines(plain) }
    const doc = await displayLyrics(raw, 'simplified')
    assert.deepEqual(doc.lines, plainLyricLines('繁体 / Test 123 🎧\n云端，测试！'))
    assert.equal(doc.plain, plain)
    assert.equal(doc.source, source)
  }
})

test('有假名或韩文时保护整份歌词，无汉字或无歌词时直接返回', async () => {
  for (const plain of ['', 'Test 123', '繁體\nかな', '繁體\nテスト', '繁體\nﾃｽﾄ', '繁體\n테스트']) {
    const raw = { source: 'online', plain, lines: plainLyricLines(plain) }
    for (const mode of ['simplified', 'traditional']) {
      assert.equal(await displayLyrics(raw, mode), raw)
    }
  }
})
