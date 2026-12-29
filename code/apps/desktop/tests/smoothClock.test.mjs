import assert from 'node:assert/strict'
import test from 'node:test'
import { indexAt, paintLyric, syncClock, timeAt } from '../src/lib/smoothClock.ts'

test('快照提前或延迟时染色连续前进，500ms 内追平原生位置', () => {
  for (const arrival of [410, 540, 660]) {
    const initial = syncClock(null, 10, true, 0)
    const clock = syncClock(initial, 10.5, true, arrival)
    let prev = timeAt(initial, arrival)
    assert.equal(timeAt(clock, arrival), prev)
    for (let i = 8; i <= 500; i += 8) {
      const t = timeAt(clock, arrival + i)
      assert.ok(t > prev && t - prev < 0.012)
      prev = t
    }
    assert.equal(timeAt(clock, arrival + 500), 11)
  }
})

test('暂停、恢复和双向跳播立即对齐，重复提交不能延长断流外推', () => {
  const start = syncClock(null, 2, true, 0)
  const paused = syncClock(start, 2.4, false, 410)
  assert.equal(timeAt(paused, 6000), 2.4)
  const resumed = syncClock(paused, 2.4, true, 6000)
  assert.equal(timeAt(resumed, 6500), 2.9)
  const seek = syncClock(resumed, 103, true, 6510)
  assert.equal(timeAt(seek, 6510), 103)
  const back = syncClock(seek, 20, true, 6600)
  assert.equal(timeAt(back, 6600), 20)
  assert.equal(syncClock(back, 20, true, 7200), back)
  assert.equal(timeAt(back, 9800), 21.1)
  assert.equal(timeAt(syncClock(back, 22, true, 9800), 9800), 22)
})

test('边界、前奏和重复时间戳保持原有换句规则', () => {
  const lines = [1, 2, 2, 5].map(time => ({ time }))
  assert.equal(indexAt([], 1), -1)
  assert.equal(indexAt(lines, 0.9), -1)
  assert.equal(indexAt(lines, 0.9, 0.12), 0)
  assert.equal(indexAt(lines, 1.94), 0)
  assert.equal(indexAt(lines, 1.95), 2)
  assert.equal(indexAt(lines, 50), 3)
})

test('高亮裁切和长句横移同帧更新，边界钳制，短句清除位移', () => {
  const fill = { style: {} }
  const text = { style: {} }
  for (const [ratio, clip, x] of [[-1, 100, 0], [0.25, 75, -40], [2, 0, -160]]) {
    paintLyric(fill, ratio, text, 160)
    assert.equal(fill.style.clipPath, `inset(0 ${clip}% 0 0)`)
    assert.equal(text.style.transform, `translateX(${x}px)`)
  }
  paintLyric(fill, 0.5, text, 0)
  assert.equal(text.style.transform, '')
})
