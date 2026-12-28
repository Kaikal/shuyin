// node --experimental-strip-types --test tests/playbackPolicy.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { canAdvance, canAutoSkipLoadFailure, earlyEnd, publishPrefetch } from '../src/lib/playbackPolicy.ts'

test('定时停止和主动暂停均不能触发曲终或轮询补播', () => {
  for (const position of [2, 4, 200]) {
    assert.equal(canAdvance({ position, want: false, endReason: 'sleep' }, false), false)
    assert.equal(canAdvance({ position, want: false }, false), false)
    assert.equal(canAdvance({ position, want: true }, true), false)
  }
  assert.equal(canAdvance({ want: false, endReason: 'natural' }, false), true)
  assert.equal(canAdvance({ want: false, endReason: 'natural' }, true), false)
  assert.equal(canAdvance({ want: true }, false), true)
})

test('开头和中段断流尝试恢复，最后十秒与未知时长走正常曲终', () => {
  assert.equal(earlyEnd(2, 200), true)
  assert.equal(earlyEnd(60, 200), true)
  assert.equal(earlyEnd(190, 200), false)
  assert.equal(earlyEnd(2, 0), false)
})

test('连续坏源仍继续寻找下一首，只有网络故障或单曲队列才等待', () => {
  assert.equal(canAutoSkipLoadFailure({ network: false, restoring: false, cancelled: false, queueLength: 320, hasNext: true }), true)
  assert.equal(canAutoSkipLoadFailure({ network: false, restoring: false, cancelled: false, queueLength: 2, hasNext: true }), true)
  assert.equal(canAutoSkipLoadFailure({ network: true, restoring: false, cancelled: false, queueLength: 320, hasNext: true }), false)
  assert.equal(canAutoSkipLoadFailure({ network: false, restoring: true, cancelled: false, queueLength: 320, hasNext: true }), false)
  assert.equal(canAutoSkipLoadFailure({ network: false, restoring: false, cancelled: false, queueLength: 1, hasNext: true }), false)
})

test('第六首取链未完成时，原生已经收到前五首', async () => {
  const sent = []
  const last = Promise.withResolvers()
  const blocked = Promise.withResolvers()
  const work = publishPrefetch([1, 2, 3, 4, 5, 6], () => true, async i => {
    if (i !== 6) return i
    blocked.resolve()
    return last.promise
  }, async (items, previous) => {
    assert.equal(previous, sent.length)
    sent.push(items)
  })
  await blocked.promise
  assert.deepEqual(sent.at(-1), [1, 2, 3, 4, 5])
  last.resolve(6)
  assert.equal(await work, 6)
  assert.deepEqual(sent.map(x => x.length), [1, 2, 3, 4, 5, 6])
})

test('预取跳过单首坏源继续交付后面的曲目，队列变更丢弃在途结果', async () => {
  for (const invalidate of [false, true]) {
    const sent = []
    let current = true
    const n = await publishPrefetch([1, 2, 3], () => current, async i => {
      if (i === 2) {
        if (!invalidate) return null
        current = false
      }
      return i
    }, async items => sent.push(items))
    assert.equal(n, invalidate ? 1 : 2)
    assert.deepEqual(sent, invalidate ? [[1]] : [[1], [1, 3]])
  }
})
