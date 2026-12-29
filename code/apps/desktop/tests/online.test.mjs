// node --test tests/online.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { compileFunction } from 'node:vm'
import ts from 'typescript'

// 每个用例独立装载真实的取链、打分和音源降档代码，只替换宿主和平台 I/O。
function compile(file) {
  const url = new URL(file, import.meta.url)
  const { outputText } = ts.transpileModule(readFileSync(url, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS },
  })
  const run = compileFunction(outputText, ['exports', 'require', 'window'], { filename: url.pathname })
  return (deps = {}) => {
    const exports = {}
    run(exports, id => {
      assert.ok(Object.hasOwn(deps, id), '缺少测试依赖 ' + id)
      return deps[id]
    }, globalThis)
    return exports
  }
}

const types = compile('../../../packages/lx-provider/src/types.ts')()
const provider = compile('../../../packages/lx-provider/src/sourceManager.ts')({ './types': types })
const titleMatch = compile('../src/lib/titleMatch.ts')()
const coverHost = compile('../src/lib/coverHost.ts')()
const loadOnline = compile('../src/lib/online.ts')
const noop = () => {}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const song = source => ({
  source, id: 'test', raw: {}, name: '模拟曲目', singer: ['测试歌手'], interval: 200,
  qualities: ['128k', 'flac'],
})

async function setup(t, { search = {}, request, probe, qualitys = ['128k'] }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const calls = []
  const sources = Object.fromEntries(['kg', ...Object.keys(search)].map(p =>
    [p, { actions: ['musicUrl'], qualitys }]))
  const host = {
    listScripts: async () => [{ name: 'mock.js', path: 'mock.js', code: '' }],
    load: async () => ({
      inited: { sources },
      requestMusicUrl: async (p, _info, q) => {
        calls.push([p, q])
        await request(p, q)
        return 'https://example.invalid/' + p
      },
    }),
  }
  const online = loadOnline({
    '@shuyin/lx-provider': {
      ...types, ...provider,
      createPlatformApis: () => Object.entries(search).map(([source, find]) => ({
        source, supportsSearch: true, search: async () => ({ list: await find(source) }),
      })),
    },
    './coverHost': coverHost,
    './titleMatch': titleMatch,
    './tauriNet': { createTauriHttpClient: noop },
    './lxWorkerHost': { createLxWorkerHost: () => host },
    './builtinSource': { createBuiltinSource: () => ({ code: noop }) },
    './sourceHealth': { bindTargets: noop, subscribe: noop, note: noop },
    './settings': { settings: { set: async () => {} } },
    './platformAccount': { bootPlatformAccounts: noop, setProfileLoader: noop },
    './bridge': { bridge: { probeAudioInfo: probe ?? (async () => ({ status: 206, duration: 200 })) } },
  })
  await online.sourceManager.loadAll('mock')
  const track = online.toLocalTrack(song('kg'))
  const play = opts => online.resolvePlayUrl(track, { quality: 'master', ...opts })
  return { online, calls, play }
}

// 逐步推进虚拟时间，让每次定时器后的 Promise 回调跑完再继续。
async function advance(t, ms) {
  await setImmediate()
  for (let n = 0; n < ms; n += 100) {
    t.mock.timers.tick(100)
    await setImmediate()
  }
}

test('原平台首次地址失效，最后重试校验成功时正常播放并复用', async t => {
  let n = 0
  const { play, calls } = await setup(t, {
    request: noop,
    probe: async () => ({ status: ++n === 1 ? 403 : 206, duration: 200 }),
  })
  const result = await play()
  assert.equal(result.platform, 'kg')
  assert.equal(result.unverified, undefined)
  assert.equal((await play()).url, result.url)
  assert.equal(calls.length, 2)
})

test('慢搜索和首选地址卡住时，其他同分平台仍能在兜底期限内接手', async t => {
  const { play, calls } = await setup(t, {
    search: { kw: p => [song(p)], tx: p => [song(p)], wy: () => wait(5000) },
    request: async p => {
      if (p === 'kg') throw new Error('HTTP 403')
      if (p === 'kw') await wait(6000)
      if (p === 'tx') await wait(300)
    },
  })
  const result = play()
  await advance(t, 7100)
  assert.equal((await result).platform, 'tx')
  assert.equal(calls.filter(([p]) => p === 'tx').length, 1)
})

test('低分候选先取到地址时，仍优先使用匹配更好的版本', async t => {
  const { play, calls } = await setup(t, {
    search: { kw: p => [{ ...song(p), singer: [] }], tx: p => [song(p)] },
    request: async p => {
      if (p === 'kg') throw new Error('HTTP 403')
      if (p === 'tx') await wait(1500)
    },
  })
  const result = play()
  await advance(t, 1500)
  assert.equal((await result).platform, 'tx')
  assert.deepEqual(calls.map(([p]) => p), ['kg', 'tx', 'kw'])
})

test('同分备用平台成功后，慢平台不再发起新的降档请求', async t => {
  const { play, calls } = await setup(t, {
    search: { kw: p => [song(p)], tx: p => [song(p)] },
    qualitys: ['128k', 'flac'],
    request: async p => {
      if (p === 'kg') throw new Error('HTTP 403')
      if (p === 'kw') {
        await wait(1500)
        throw new Error('超时')
      }
    },
  })
  const result = play()
  await advance(t, 3200)
  assert.equal((await result).platform, 'tx')
  assert.deepEqual(calls.filter(([p]) => p === 'kw'), [['kw', 'flac']])
})

test('打满 11 秒预算后，晚到的失败不会继续降档或触发其他平台', async t => {
  const { play, calls } = await setup(t, {
    search: { kw: p => [song(p)], tx: p => [song(p)], wy: () => wait(5000) },
    qualitys: ['128k', 'flac'],
    request: async () => { await wait(8000); throw new Error('超时') },
  })
  const result = assert.rejects(play(), /取播放地址超时|网络不稳/)
  await advance(t, 11000)
  await result
  await advance(t, 10000)
  assert.deepEqual(calls, [['kg', 'flac'], ['kw', 'flac'], ['tx', 'flac'], ['kg', 'flac']])
})

test('切歌打断最后重试时，旧结果不能写入缓存', async t => {
  let stopped = false
  let n = 0
  const { play, calls, online } = await setup(t, {
    request: async () => {
      if (++n === 1) throw new Error('HTTP 403')
      if (n === 2) await wait(500)
    },
  })
  const result = assert.rejects(play({ cancel: () => stopped }), online.StaleResolve)
  await advance(t, 200)
  stopped = true
  await advance(t, 400)
  await result
  await play()
  assert.equal(calls.length, 3)
})

test('跨平台首次和记忆命中均从该版本实际支持的档位起步', async t => {
  const { online, play, calls } = await setup(t, {
    search: { kw: p => [song(p)] },
    qualitys: ['128k', 'flac', 'master'],
    request: p => { if (p === 'kg') throw new Error('HTTP 403') },
  })
  assert.equal((await play()).quality, 'flac')
  online.forgetResolved('online:kg:test')
  assert.equal((await play()).quality, 'flac')
  assert.deepEqual(calls.filter(([p]) => p === 'kw'), [['kw', 'flac'], ['kw', 'flac']])
})

test('原平台返回试听、搜索只找到不同版本时仍然拒绝播放', async t => {
  const { play, calls } = await setup(t, {
    search: { tx: p => [{ ...song(p), name: '模拟曲目 (DJ版)' }] },
    request: noop,
    probe: async () => ({ status: 206, duration: 30 }),
  })
  await assert.rejects(play(), /暂时取不到/)
  assert.ok(calls.every(([p]) => p === 'kg'))
})
