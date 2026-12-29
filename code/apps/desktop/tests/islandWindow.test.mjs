import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { islandSeekTime, waitingForIslandSeek, watchIslandBounds } from '../src/lib/islandWindow.ts'

test('灵动岛按松手坐标跳播，越界钳制，支持回到零和小数秒', () => {
  const rect = { left: 10, width: 300 }
  assert.equal(islandSeekTime(160, rect, 120), 60)
  assert.equal(islandSeekTime(-5, rect, 120), 0)
  assert.equal(islandSeekTime(310, rect, 120), 120)
  assert.equal(islandSeekTime(322, rect, 120.18), 120.18)
  assert.equal(islandSeekTime(85, rect, 121), 30.3)
})

test('跳播时不接受旧快照或 seeking 帧，连续拖动只确认新目标，超时恢复真值', () => {
  const wait = (target, position, now, seeking = false, playing = true) =>
    waitingForIslandSeek({ target, until: 4000 }, { position, seeking, playing }, now)
  assert.equal(wait(60, 9, 50), true)
  assert.equal(wait(60, 60, 250, true), true)
  assert.equal(wait(60, 60.24, 500), false)
  assert.equal(wait(0, 60.24, 520), true)
  assert.equal(wait(0, 0, 750, false, false), false)
  assert.equal(wait(0, 0.1, 750, false, false), true)
  assert.equal(wait(50, 10, 4000, true), false)
})

function fixture(t, height = 136) {
  const calls = []
  const densities = []
  const before = { window: globalThis.window, matchMedia: globalThis.matchMedia }
  globalThis.window = { devicePixelRatio: 1, innerHeight: height }
  globalThis.matchMedia = query => {
    const target = new EventTarget()
    densities.push({ target, query })
    return target
  }
  t.after(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  })
  function watch(mode, ...animations) {
    const surface = { getAnimations: () => animations.map(finished => ({ finished })) }
    return watchIslandBounds(mode, surface, (m, scale) => calls.push([m, scale]))
  }
  return { watch, calls, densities }
}

test('展开和从小条置顶时先放大窗口，不等待动画', t => {
  const { watch, calls } = fixture(t, 8)
  const pending = new Promise(() => {})
  watch('pinned', pending)()
  watch('expanded', pending)()
  assert.deepEqual(calls, [['pinned', 1], ['expanded', 1]])
})

test('自动隐藏等宽高动画都结束才释放窗口，减弱动效时立即释放', async t => {
  const { watch, calls } = fixture(t)
  const w = Promise.withResolvers()
  const h = Promise.withResolvers()
  const stop = watch('peek', w.promise, h.promise)
  w.resolve()
  await setImmediate()
  assert.deepEqual(calls, [])
  h.resolve()
  await setImmediate()
  assert.deepEqual(calls, [['peek', 1]])
  stop()
  watch('pinned')()
  assert.deepEqual(calls.at(-1), ['pinned', 1])
})

test('指针折返时取消旧缩窗，取消动画也不会让置顶窗口停在展开尺寸', async t => {
  const { watch, calls } = fixture(t)
  const hiding = Promise.withResolvers()
  watch('peek', hiding.promise)()
  const leave = watch('expanded')
  hiding.reject(new Error('transitioncancel'))
  await setImmediate()
  assert.deepEqual(calls, [['expanded', 1]])
  leave()
  const pinning = Promise.withResolvers()
  watch('pinned', pinning.promise)
  assert.equal(calls.length, 1)
  pinning.reject(new Error('transitioncancel'))
  await setImmediate()
  assert.deepEqual(calls.at(-1), ['pinned', 1])
})

test('连续切换 DPI 后重建监听，退出旧形态不再触发调整', t => {
  const { watch, calls, densities } = fixture(t)
  const stop = watch('peek')
  for (const scale of [1.25, 1.5]) {
    window.devicePixelRatio = scale
    densities.at(-1).target.dispatchEvent(new Event('change'))
    assert.equal(densities.at(-1).query, '(resolution: ' + scale + 'dppx)')
  }
  stop()
  for (const { target } of densities) target.dispatchEvent(new Event('change'))
  assert.deepEqual(calls, [['peek', 1], ['peek', 1.25], ['peek', 1.5]])
})
