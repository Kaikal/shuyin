// node --experimental-strip-types --test tests/playbackPolicy.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  cacheLabel, canAdvance, canAutoSkipLoadFailure, earlyEnd, networkRetryDelay, playbackIndex,
  playbackSource, publishPrefetch, shouldRecoverLoadTimeout, tailCatchUpIndex,
} from '../src/lib/playbackPolicy.ts'
import {
  advance, enqueue, restoreShuffleOrder, skipNext, skipPrev, upcomingTracks,
} from '../../../packages/core/src/index.ts'

function shuffled() {
  const queue = Array.from({ length: 5 }, (_, i) => ({ id: String(i), duration: 200 }))
  return { queue, index: 4, repeat: 'shuffle', order: ['4', '1', '3', '0', '2'] }
}

test('手动切歌、曲终和预告共用随机顺序，经过最后一首时只回绕一次', () => {
  const q = shuffled()
  const plan = upcomingTracks(q, 8)
  assert.deepEqual(plan.map(p => p.index), [1, 3, 0, 2, 4])
  let cursor = q
  for (const p of plan) {
    assert.equal(skipNext(cursor).index, p.index)
    assert.equal(advance(cursor).index, p.index)
    assert.equal(skipPrev(advance(cursor)).index, cursor.index)
    cursor = advance(cursor)
  }
  const one = { ...q, repeat: 'one' }
  assert.deepEqual(upcomingTracks(one, 3).map(p => p.index), [4, 4, 4])
  assert.equal(skipNext(one).index, 0)
})

test('随机顺序可恢复，失效记录重建，插入或移动下一首都与预取一致', () => {
  const q = shuffled()
  assert.deepEqual(restoreShuffleOrder(q.queue, '1', q.order), q.order)
  for (const invalid of [null, ['1'], ['1', '1', '2', '3', '4'], ['0', '1', '2', '3', '5']]) {
    const order = restoreShuffleOrder(q.queue, '1', invalid)
    assert.equal(order[0], '1')
    assert.deepEqual(order.slice().sort(), ['0', '1', '2', '3', '4'])
  }
  for (const t of [{ id: 'extra' }, q.queue[0]]) {
    const next = enqueue(q, t, 'next')
    assert.equal(upcomingTracks(next, 1)[0].track.id, t.id)
    assert.equal(next.queue[skipNext(next).index].id, t.id)
  }
  assert.deepEqual(q.order, ['4', '1', '3', '0', '2'])
})

test('切歌等待确认时忽略旧曲尾帧，后台自然结束可按实际随机下标接续', () => {
  const q = shuffled()
  const end = { index: 1, playing: false, want: false, endReason: 'natural', position: 200, duration: 200 }
  assert.equal(canAdvance(end, false, 4), false)
  assert.equal(canAdvance({ ...end, index: undefined }, false, 0), false)
  assert.equal(canAdvance(end, false, 1), true)
  assert.equal(canAdvance(end, false), true)
  assert.equal(tailCatchUpIndex(q, end), 1)
  assert.equal(tailCatchUpIndex(q, { ...end, duration: 180 }), null)
  assert.equal(tailCatchUpIndex(q, { ...end, playing: true }), null)
  assert.equal(tailCatchUpIndex({ ...q, repeat: 'sequence' }, end), null)
  assert.equal(playbackIndex(true, true, -1, 4, 1), 1)
  assert.equal(playbackIndex(true, false, -1, 1, 4), 1)
  assert.equal(playbackIndex(true, false, 0, 1, 4), 0)
})

test('交接期间不套用旧来源，原生直链和缓存标签对应实际播放的曲目', () => {
  assert.equal(playbackSource({ index: 4, trackPath: 'old.wav' }, 1), null)
  assert.deepEqual(playbackSource({ index: 1, track_url: 'stream' }, 1), { src: 'stream', cached: false })
  assert.deepEqual(playbackSource({ index: 1, trackPath: 'new.wav' }, 1), { src: 'new.wav', cached: true })
  assert.equal(cacheLabel('平台/来源/版本'), '来源/版本 · 缓存')
  assert.equal(cacheLabel(''), '本地缓存')
})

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

test('自动接歌超时只采信新曲进度，尊重原生暂停与定时停止', () => {
  const tail = { index: 3, position: 230, playing: false, want: true }
  assert.equal(shouldRecoverLoadTimeout(tail, 4), true)
  assert.equal(shouldRecoverLoadTimeout({ ...tail, pending: 3 }, 3), true)
  assert.equal(shouldRecoverLoadTimeout({ ...tail, want: false, endReason: 'natural' }, 4), true)
  assert.equal(shouldRecoverLoadTimeout({ ...tail, index: 4, position: 7 }, 4), false)
  assert.equal(shouldRecoverLoadTimeout({ ...tail, playing: true }, 4), false)
  assert.equal(shouldRecoverLoadTimeout({ ...tail, want: false }, 4), false)
  assert.equal(shouldRecoverLoadTimeout({ ...tail, endReason: 'sleep' }, 4), false)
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

test('安卓在没有恢复事件时退避重试，其他平台仍只重试两次', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(n => networkRetryDelay(true, n)),
    [6000, 6000, 25000, 60000, 120000, Infinity])
  assert.equal(networkRetryDelay(false, 2), Infinity)
})
