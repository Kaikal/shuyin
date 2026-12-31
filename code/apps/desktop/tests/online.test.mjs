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
  return (deps = {}, window = globalThis) => {
    const exports = {}
    run(exports, id => {
      assert.ok(Object.hasOwn(deps, id), '缺少测试依赖 ' + id)
      return deps[id]
    }, window)
    return exports
  }
}

const types = compile('../../../packages/lx-provider/src/types.ts')()
const core = compile('../../../packages/core/src/index.ts')()
const { parseLrc } = core
const http = compile('../../../packages/lx-provider/src/http.ts')({ './types': types })
const deps = {
  '../types': types, '../http': http, '../md5': compile('../../../packages/lx-provider/src/md5.ts')(),
  '../wordLyrics': compile('../../../packages/lx-provider/src/wordLyrics.ts')({ './http': http }),
}
const platform = name => compile('../../../packages/lx-provider/src/platforms/' + name + '.ts')(deps)
const { createWyApi } = platform('wy')
const { createKgApi } = platform('kg')
const { createTxApi } = platform('tx')
const { createKwApi } = platform('kw')

const base64 = text => Buffer.from(text).toString('base64')
const ok = body => ({ status: 200, body: JSON.stringify(body) })
const rows = async api => parseLrc((await api.getLyric('fixture')).lyric)
const timed = [{
  time: 65.125, text: '甲乙', words: [
    { start: 65.25, end: 65.5, endIndex: 1 },
    { start: 66, end: 67.125, endIndex: 2 },
  ],
}]

function kugou(result, calls) {
  return createKgApi({ request: async req => {
    const url = new URL(req.url)
    if (url.pathname === '/search') return ok({ candidates: [{ id: 1, accesskey: 'fixture' }] })
    const format = url.searchParams.get('fmt')
    calls.push(format)
    return format === 'krc' ? result : ok({ content: base64('[00:01]旧行') })
  } })
}

test('酷狗 KRC 的字偏移相对行首，保留停顿和毫秒精度', async () => {
  const calls = []
  const result = ok({ content: base64('[id:test]\r\n[65125,2000]<125,250,0>甲<875,1125,0>乙') })
  assert.deepEqual(await rows(kugou(result, calls)), timed)
  assert.deepEqual(calls, ['krc'])
})

test('酷狗拒绝、非文本、错序和截断标记均回退普通 LRC', async () => {
  for (const result of [
    { status: 403 }, ok({ content: base64('krc1\0\0') }),
    ok({ content: base64('[100,900]<300,50,0>甲<0,50,0>乙') }),
    ok({ content: base64('[100,900]<0,50,0>甲<50,乙') }),
  ]) {
    const calls = []
    assert.deepEqual(await rows(kugou(result, calls)), [{ time: 1, text: '旧行' }])
    assert.deepEqual(calls, ['krc', 'lrc'])
  }
})

test('QQ 音乐 QRC 文本在前，字时刻为绝对毫秒，支持 XML 和 Base64', async () => {
  const row = '[65125,2000]甲(65250,250)乙(66000,1125)'
  for (const lyric of [row, base64('<QrcInfos><Lyric_1 LyricContent="[ti:测试]&#10;' + row + '"/></QrcInfos>')]) {
    const api = createTxApi({ request: async req => {
      const { req_1: r } = JSON.parse(req.body)
      assert.equal(r.method, 'GetPlayLyricInfo')
      assert.equal(r.param.qrc, 1)
      assert.equal(r.param.songMid, 'fixture')
      return ok({ req_1: { code: 0, data: { lyric } } })
    } })
    assert.deepEqual(await rows(api), timed)
  }
})

test('QQ 音乐兼容字符串成功码，独立可读 QRC 优先于同包的逐行歌词', async () => {
  const api = createTxApi({ request: async req => {
    const { param } = JSON.parse(req.body).req_1
    assert.equal(param.songId, 123)
    return ok({ code: '0', req_1: { code: '0', data: {
      lyric: '[01:05.12]甲乙', qrc: base64('[65125,2000]甲(65250,250)乙(66000,1125)'),
    } } })
  } })
  const result = await api.getLyric('fixture', 'fixture', { songId: '0', id: ' 123 ' })
  assert.deepEqual(parseLrc(result.lyric), timed)
})

test('QQ 音乐无权限、非文本和异常字时间回退，保留原有翻译和转义处理', async () => {
  for (const lyric of [null, '00000000000000000000000000000000', '[65125,2000]甲(125,250)', '[1000,10]甲(1000,10)乙']) {
    const calls = []
    const api = createTxApi({ request: async req => {
      calls.push(req.method)
      if (req.method === 'POST') return lyric ? ok({ req_1: { data: { lyric } } }) : { status: 403 }
      return ok({ lyric: '[00&#58;01]旧行', trans: '译文' })
    } })
    assert.deepEqual(await api.getLyric('fixture'), { lyric: '[00:01]旧行', tlyric: '译文' })
    assert.deepEqual(calls, ['POST', 'GET'])
  }
})

const kuwo = lrclist => createKwApi({ request: async () => ok({ data: { lrclist } }) })
test('酷我结构化行以秒为单位，保留内嵌绝对字时刻，普通行不伪造字时间', async () => {
  const lines = await rows(kuwo([
    { time: '65.125', lineLyric: '&lt;01:05.250&gt;甲<01:05.500><01:06>乙<01:07.125>' },
    { time: '70.25', lineLyric: '普通行' },
    { time: '75', lineLyric: '<01:16>丙<01:15>丁' },
    { time: 'NaN', lineLyric: '无效' }, null,
  ]))
  assert.deepEqual(lines, [...timed, { time: 70.25, text: '普通行' }, { time: 75, text: '丙丁' }])
  assert.deepEqual(await rows(kuwo({})), [])
})

test('网易云逐字响应优先，缓存为可重读的增强 LRC，保留行内间隔', async () => {
  const api = createWyApi({ request: async req => {
    assert.match(req.url, /lyric\/v1$/)
    assert.match(req.body, /yv=-1/)
    return { status: 200, body: {
      lrc: { lyric: '[00:10]普通行' },
      yrc: { lyric: '{"t":0}\n[10000,4000](10200,300,0)甲(12000,2000,0)乙' },
    } }
  } })
  const { lyric } = await api.getLyric('fixture')
  assert.deepEqual(parseLrc(lyric), [{
    time: 10, text: '甲乙', words: [
      { start: 10.2, end: 10.5, endIndex: 1 }, { start: 12, end: 14, endIndex: 2 },
    ],
  }])
})

test('网易云逐字格式异常时保留普通歌词，接口失败时仍能使用旧接口', async () => {
  const lyric = '[00:01]测试'
  const api = createWyApi({ request: async () => ({
    status: 200, body: { lrc: { lyric }, yrc: { lyric: '[1000,1000]没有字标' } },
  }) })
  assert.equal((await api.getLyric('fixture')).lyric, lyric)
  const backup = createWyApi({ request: async req => req.method === 'POST'
    ? { status: 503 }
    : { status: 200, body: { lrc: { lyric }, klyric: { lyric: '[1000,600](0,200)甲(300,300)乙' } } },
  })
  const [line] = parseLrc((await backup.getLyric('fixture')).lyric)
  assert.equal(line.text, '甲乙')
  assert.deepEqual(line.words.map(w => w.start), [1, 1.3])
})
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

async function setup(t, { search = {}, request, probe, qualitys = ['128k'], lyrics = {} }) {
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
    '@shuyin/core': core,
    '@shuyin/lx-provider': {
      ...types, ...provider,
      createPlatformApis: () => Object.keys({ ...lyrics, ...search }).map(source => ({
        source, supportsSearch: !!search[source], search: async () => ({ list: await search[source](source) }),
        getLyric: lyrics[source] && (async (...args) => ({ lyric: await lyrics[source](...args) })),
      })),
    },
    './coverHost': coverHost,
    './titleMatch': titleMatch,
    './tauriNet': { createTauriHttpClient: noop },
    './lxWorkerHost': { createLxWorkerHost: () => host },
    './builtinSource': { createBuiltinSource: () => ({ code: noop }) },
    './sourceHealth': { bindTargets: noop, subscribe: noop, note: noop },
    './settings': { settings: { set: async () => {}, get: async () => null } },
    './platformAccount': { bootPlatformAccounts: noop, setProfileLoader: noop },
    './bridge': { bridge: { probeAudioInfo: probe ?? (async () => ({ status: 206, duration: 200 })) } },
  })
  await online.sourceManager.loadAll('mock')
  const track = online.toLocalTrack(song('kg'))
  const play = opts => online.resolvePlayUrl(track, { quality: 'master', ...opts })
  return { online, calls, play, track }
}

test('iOS 锁屏接歌保留没有取链原料的缓存曲目及其队列位置', async t => {
  const { online } = await setup(t, {})
  const track = { id: 'online:tx:offline', title: 'test', duration: 180 }
  const item = online.nativeChainItem(track, 7, '320k')
  assert.equal(item?.index, 7)
  assert.equal(item.id, track.id)
  assert.equal(item.duration, track.duration)
  assert.equal(item.raw, null)
})

// 逐步推进虚拟时间，让每次定时器后的 Promise 回调跑完再继续。
async function advance(t, ms) {
  await setImmediate()
  for (let n = 0; n < ms; n += 100) {
    t.mock.timers.tick(100)
    await setImmediate()
  }
}

const loadMedia = compile('../src/lib/mediaCache.ts')
const loadPlaybackLyrics = compile('../src/lib/playbackLyrics.ts')
const lineText = '[00:01]甲乙'
const wordText = '[00:01]<00:01>甲<00:01.2><00:02>乙<00:03>'
const findSong = p => [song(p)]

// 复用相同的文件及索引模拟冷启动，不访问用户缓存。
function lyricPlayer(online, { files = new Map(), settings = new Map(), fallback = async () => null } = {}) {
  const media = loadMedia({
    '@tauri-apps/api/core': {}, './coverHost': coverHost,
    './settings': { settings: { get: async key => settings.get(key), set: async (key, value) => settings.set(key, value) } },
    './bridge': {
      isTauri: true, bridge: {
        cacheSlot: async (key, ext) => key + ext,
        writeTextAbs: async (path, text) => files.set(path, text),
        invoke: async (_cmd, { path }) => files.get(path),
      },
    },
  })
  const { lyricsFor } = loadPlaybackLyrics({
    './online': online, './mediaCache': media, './lyrics': { searchOnlineLyrics: fallback },
  })
  return { files, settings, media, lyricsFor }
}

test('本平台逐字直接命中，预取和前台共用请求，不搜索其他平台', async t => {
  let requests = 0
  let searches = 0
  const { online, track } = await setup(t, {
    search: { wy: p => { searches++; return findSong(p) } },
    lyrics: { kg: async () => { requests++; await wait(100); return wordText }, wy: () => wordText },
  })
  const player = lyricPlayer(online)
  const jobs = [player.lyricsFor(track, { prefetch: true }), player.lyricsFor(track)]
  await advance(t, 200)
  for (const doc of await Promise.all(jobs)) {
    assert.equal(doc.provider, '酷狗')
    assert.equal(doc.lines[0].words[1].start, 2)
  }
  assert.equal(requests, 1)
  assert.equal(searches, 0)
  assert.equal(await player.media.cachedLyric(track.id), wordText)
})

test('本平台逐行立即显示，其他逐行不截断后续逐字，慢搜索不阻塞，保留两份离线缓存', async t => {
  const previews = []
  let offline = false
  let late = 0
  const { online, track } = await setup(t, {
    search: { kw: findSong, wy: async p => { await wait(5000); return findSong(p) }, tx: findSong },
    lyrics: {
      kg: () => offline ? '' : lineText, kw: () => '[00:01]其他行',
      wy: () => { late++; return wordText }, tx: async () => { await wait(300); return wordText },
    },
  })
  const player = lyricPlayer(online)
  const job = player.lyricsFor(track, { preview: doc => previews.push(doc.plain) })
  await advance(t, 100)
  assert.deepEqual(previews, [lineText])
  await advance(t, 300)
  const doc = await job
  assert.equal(doc.provider, 'QQ音乐')
  assert.equal(doc.plain, wordText)
  assert.equal(await player.media.cachedLyric(track.id), lineText)
  await advance(t, 6000)
  assert.equal(late, 0)
  offline = true
  const cold = lyricPlayer(online, player)
  const cached = await cold.lyricsFor(track)
  assert.equal(cached.plain, wordText)
  assert.equal(cached.provider, 'QQ音乐')
  assert.equal(await cold.media.cachedLyric(track.id), lineText)
  online.toLocalTrack({ ...song('kg'), name: '模拟曲目 (Live)' })
  assert.equal((await cold.lyricsFor(track, { prefetch: true })).plain, lineText)
  online.toLocalTrack(song('kg'))
  t.mock.timers.tick(8 * 24 * 3600 * 1000)
  assert.equal((await cold.lyricsFor(track, { prefetch: true })).plain, lineText)
})

test('完整歌名、歌手、时长或版本不匹配时，逐字和普通行均不替换', async t => {
  let reads = 0
  const { online, track } = await setup(t, {
    search: { tx: p => [
      ...['模拟', '模拟曲目续', '模拟曲目 (现场)', '模拟曲目 (DJ版)', '模拟曲目 (翻唱)',
        '模拟曲目 (加速版)', '模拟曲目 (Live)', '模拟曲目 (sped up)'].map(name => ({ ...song(p), name })),
      ...[[], ['测试歌手二'], ['测试歌手', '另一人']].map(singer => ({ ...song(p), singer })),
      ...[0, 203, 210].map(interval => ({ ...song(p), interval })),
      { ...song(p), albumName: '测试演唱会' },
    ] },
    lyrics: { kg: () => lineText, tx: () => { reads++; return wordText } },
  })
  assert.equal((await online.onlineLyric(track)).text, lineText)
  assert.equal(reads, 0)
})

test('QQ 逐行歌词按相邻字速缩短长空档的染色，原词、行首、快句和逐字不变', async t => {
  const { online } = await setup(t, {})
  const text = '[00:18.10]一二三四\n[00:19.30]五六七八\n[00:20.50]春夏秋冬\n[00:22.20]甲乙丙丁戊己庚\n[00:27.09]山川日月'
  const qq = online.readOnlineLyric(text, 'online:tx:example', true)
  assert.equal(qq.timing, 'lines')
  assert.equal(qq.doc.plain, text)
  const row = qq.doc.lines[3]
  assert.equal(row.time, 22.2)
  assert.equal(qq.doc.lines[4].time, 27.09)
  assert.ok(Math.abs(row.estimatedDuration - 2.1) < 1e-6)
  assert.equal(row.words, undefined)
  assert.equal(qq.doc.lines[1].estimatedDuration, undefined)
  assert.equal(online.readOnlineLyric(text, 'online:wy:example', true).doc.lines[3].estimatedDuration, undefined)
  assert.deepEqual(online.readOnlineLyric(wordText, 'online:tx:example', true).doc.lines, parseLrc(wordText))
})

test('副歌重复时对齐每次出现的时刻，拒绝整体慢半拍以上和完全不相干的逐字歌词', async t => {
  const { online } = await setup(t, {})
  const rows = (delay, text, words) => Array.from({ length: 6 }, (_, i) => {
    const stamp = '00:' + (10 + 4 * i + delay).toFixed(2)
    return '[' + stamp + ']' + (words ? '<' + stamp + '>' : '') + text
  }).join('\n')
  const base = online.readOnlineLyric(rows(0, '重复句', false), 'online:tx:test', true)
  for (const [delta, text, valid] of [[-.27, '重复句', true], [.8, '重复句', false], [0, '另一版', false]]) {
    const other = online.readOnlineLyric(rows(delta, text, true), 'online:wy:test', false)
    assert.equal(online.alignedLyrics(base, other, 200), valid)
  }
})

test('两个相同句子的时刻明显冲突时拒绝跨平台逐字替换', async t => {
  const own = '[00:10]第一段\n[00:20]第二段'
  const { online, track } = await setup(t, {
    search: { tx: findSong },
    lyrics: { kg: () => own, tx: () => '[00:20]<00:20>第一段<00:22>\n[00:30]<00:30>第二段<00:32>' },
  })
  assert.equal((await online.onlineLyric(track)).text, own)
})

test('跨平台逐行优于纯文本，与逐字结果一样不冒充本平台命中', async t => {
  const { online, track } = await setup(t, {
    search: { wy: findSong, tx: findSong },
    lyrics: { kg: () => '文本', wy: () => '其他文本', tx: () => lineText },
  })
  const result = await online.onlineLyric(track)
  assert.equal(result.exact, false)
  assert.equal(result.text, lineText)
  assert.equal(result.sourceId, 'online:tx:test')
  const player = lyricPlayer(online)
  assert.equal((await player.lyricsFor(track)).plain, lineText)
  assert.equal(await player.media.cachedLyric(track.id), '文本')
  assert.equal(player.files.size, 1)
})

test('四平台旧逐行缓存先显示再升级，预告不联网，离线重试不会丢字', async t => {
  let calls = 0
  let offline = false
  const sources = ['wy', 'kw', 'kg', 'tx']
  const { online } = await setup(t, {
    lyrics: Object.fromEntries(sources.map(p => [p, () => { calls++; return offline ? '' : wordText }])),
  })
  const player = lyricPlayer(online)
  for (const source of sources) {
    const track = online.toLocalTrack(song(source))
    await player.media.rememberLyric(track.id, lineText)
    const before = calls
    assert.equal((await player.lyricsFor(track, { prefetch: true })).plain, lineText)
    assert.equal(calls, before)
    const preview = []
    offline = false
    assert.equal((await player.lyricsFor(track, { preview: d => preview.push(d.plain) })).plain, wordText)
    assert.deepEqual(preview, [lineText])
    assert.equal(await player.media.cachedLyric(track.id), wordText)
    offline = true
    assert.equal((await player.lyricsFor(track, { retry: true })).plain, wordText)
    assert.equal(await player.media.cachedLyric(track.id), wordText)
  }
})

test('播放换源后使用实际版本的 ID、时长和歌手，切回后仍能读原词', async t => {
  const { online, track, play } = await setup(t, {
    request: p => { if (p === 'kg') throw new Error('HTTP 403') },
    search: { kw: p => [{ ...song(p), id: 'alt', interval: 202 }] },
    lyrics: { kg: () => lineText, kw: id => id === 'alt' ? wordText : '' },
  })
  const player = lyricPlayer(online)
  await player.media.rememberLyric(track.id, lineText)
  assert.equal((await play()).platform, 'kw')
  assert.equal(online.lyricTarget(track).interval, 202)
  assert.equal((await player.lyricsFor(track)).provider, '酷我')
  assert.equal(await player.media.cachedLyric('online:kw:alt'), wordText)
  online.forgetSubstitute(track.id)
  assert.equal((await player.lyricsFor(track, { prefetch: true })).plain, lineText)
})

test('超时后保留原词，过期请求不会回写，前台重复播放不立刻重查', async t => {
  let reads = 0
  const { online, track } = await setup(t, {
    search: { tx: findSong },
    lyrics: { kg: () => lineText, tx: async () => { reads++; await wait(15000); return wordText } },
  })
  const player = lyricPlayer(online)
  const job = player.lyricsFor(track)
  await advance(t, 10100)
  assert.equal((await job).plain, lineText)
  await advance(t, 6000)
  assert.equal((await player.lyricsFor(track)).plain, lineText)
  assert.equal(player.files.size, 1)
  assert.equal(reads, 1)
})

test('手动选词优先，切歌后未结束的搜索不再派发请求或写入匹配缓存', async t => {
  let request = 1
  let reads = 0
  const { online, track } = await setup(t, {
    search: { kw: async p => { await wait(500); return findSong(p) }, wy: findSong, tx: findSong },
    lyrics: {
      kg: () => lineText, kw: () => { reads++; return wordText },
      wy: async () => { reads++; await wait(400); return wordText }, tx: () => { reads++; return wordText },
    },
  })
  const player = lyricPlayer(online)
  let shown
  const active = () => request === 1
  const job = player.lyricsFor(track, { active, preview: doc => { shown = doc.plain } })
    .then(doc => { if (active()) shown = doc.plain })
  await advance(t, 100)
  assert.equal(shown, lineText)
  request++
  shown = '手动选择'
  await advance(t, 600)
  await job
  assert.equal(shown, '手动选择')
  assert.equal(player.files.size, 1)
  assert.equal(reads, 1)
})

test('换源音频重启后从缓存索引还原实际版本，原始响应和地址不写入索引', async t => {
  const { online, track, play } = await setup(t, {
    request: p => { if (p === 'kg') throw new Error('HTTP 403') },
    search: { kw: p => [{ ...song(p), id: 'other', raw: { fixture: true } }] },
  })
  const resolved = await play()
  assert.equal(resolved.lyricSong.source, 'kw')
  const player = lyricPlayer(online)
  await player.media.rememberLyric('online:kw:other', wordText)
  await player.media.rememberLyric(track.id, lineText)
  const loadAudio = compile('../src/lib/audioCache.ts')
  const boot = () => loadAudio({
    './bridge': { bridge: { isNative: true, cacheSlot: async () => 'fixture.mp3', downloadTrack: async () => 32 } },
    './idle': { waitIdle: async () => {} }, './mediaCache': player.media, './titleMatch': titleMatch,
    './settings': { settings: {
      get: async key => player.settings.get(key), set: async (key, value) => player.settings.set(key, value),
    } },
  }, { addEventListener: noop, setTimeout, clearTimeout })
  const write = boot().warmCache(track.id, resolved.url, 10, '128k', 'fixture', resolved.lyricSong)
  await advance(t, 1200)
  assert.equal(await write, 32)
  const index = player.settings.get('cache.audioIndex')[track.id]
  assert.equal(Object.hasOwn(index.lyricSong, 'raw'), false)
  assert.equal(JSON.stringify(index).includes(resolved.url), false)
  online.forgetSubstitute(track.id)
  const cold = boot()
  await cold.hasCachedAudio(track.id)
  const audio = cold.cachedLyricSong(track.id)
  assert.equal(online.lyricSourceId(track.id, audio), 'online:kw:other')
  const doc = await lyricPlayer(online, player).lyricsFor(track, { audio })
  assert.equal(doc.plain, wordText)
  assert.equal(doc.provider, '酷我')
})

test('自动兜底拒绝不同歌手或翻唱版，手动搜索仍按用户指定查询', async () => {
  const requests = []
  const { searchOnlineLyrics, forceOnlineLyrics } = compile('../src/lib/lyrics.ts')({
    '@shuyin/core': core, './mediaCache': {}, './titleMatch': titleMatch,
    './bridge': { bridge: { isNative: true, invoke: async (_cmd, { req }) => {
      const url = new URL(req.url)
      requests.push(url.searchParams.get('track_name'))
      if (url.pathname === '/api/get') return ok({ plainLyrics: '手选版本' })
      return ok([
        { trackName: '模拟曲目 (翻唱)', artistName: '测试歌手', duration: 200, syncedLyrics: lineText },
        { trackName: '模拟曲目', artistName: '其他人', duration: 200, syncedLyrics: wordText },
      ])
    } } },
  })
  const track = { id: 'online:kg:test', title: '模拟曲目', artist: '测试歌手', duration: 200 }
  assert.equal(await searchOnlineLyrics(track), null)
  const choice = await forceOnlineLyrics(track, { title: '指定版本', artist: '指定歌手' })
  assert.equal(choice.plain, '手选版本')
  assert.deepEqual(requests, ['模拟曲目', '指定版本'])
})

test('连续切歌时跨曲目最多两个搜索，结束后只给最后一首取字时间', async t => {
  let pending = 0
  let peak = 0
  const reads = []
  let current
  const slow = async p => {
    const id = String(current)
    peak = Math.max(peak, ++pending)
    await wait(500)
    pending--
    return [{ ...song(p), id }]
  }
  const read = id => { reads.push(id); return wordText }
  const { online } = await setup(t, {
    search: { wy: slow, tx: slow, kw: slow },
    lyrics: { kg: () => lineText, kw: read, wy: read, tx: read },
  })
  const jobs = []
  for (let i = 0; i < 5; i++) {
    current = i
    const track = online.toLocalTrack({ ...song('kg'), id: String(i) })
    jobs.push(online.onlineLyric(track, false, { active: () => current === i }))
    await advance(t, 100)
  }
  await advance(t, 1000)
  const results = await Promise.all(jobs)
  assert.equal(peak, 2)
  // 两家同时完成搜索时均可取词，不能为已切走的前四首继续取词。
  assert.deepEqual(reads, ['4', '4'])
  assert.deepEqual(results.slice(0, 4), [null, null, null, null])
  assert.equal(results[4].text, wordText)
})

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

test('时长软失败不能绕过版本校验，文件与目标同名也要排除混音署名', async t => {
  let tag = { title: '模拟曲目 (EDM)', artist: '测试歌手' }
  const { play, online } = await setup(t, {
    request: noop,
    probe: async () => ({ status: 206, duration: 218, ...tag }),
  })
  assert.equal(online.isNetworkFailure('暂时取不到音源（搜索超时；网络请求太密集，稍后重试）'), true)
  await assert.rejects(play())
  tag = { title: '模拟曲目', artist: 'DJ 测试' }
  await assert.rejects(play())
  assert.equal(titleMatch.versionMismatch('牡丹亭 (Live)', '牡丹亭 (Live EDM)'), true)
  assert.equal(titleMatch.versionMismatch('牡丹亭', '牡丹亭（舞曲版）'), true)
  assert.equal(titleMatch.versionMismatch('牡丹亭（电音版）', '牡丹亭 (EDM)'), false)
  assert.equal(titleMatch.unexpectedDanceMix('某首歌', 'DJ 甲', '某首歌', 'DJ 甲'), false)
})

test('未校验的手动地址不进入自动接歌或复用缓存', async t => {
  let duration = 218
  const { play, calls } = await setup(t, {
    request: noop,
    probe: async () => ({ status: 206, duration }),
  })
  assert.equal((await play()).unverified, true)
  await assert.rejects(play({ prefetch: true }))
  duration = 200
  assert.equal((await play({ prefetch: true })).unverified, undefined)
  assert.equal(calls.length, 5)
})

test('安卓脚本请求并发受限，切歌后过期请求不会挤入网络线程池', async t => {
  const workers = []
  class Worker {
    constructor() {
      workers.push(this)
      queueMicrotask(() => this.message({ type: 'inited' }))
    }
    postMessage() {}
    terminate() {}
    message(data) { this.onmessage({ data }) }
  }
  const previous = globalThis.Worker
  globalThis.Worker = Worker
  t.after(() => {
    if (previous) globalThis.Worker = previous
    else delete globalThis.Worker
  })
  const { createLxWorkerHost } = compile('../src/lib/lxWorkerHost.ts')({
    './bridge': { isAndroid: true },
    './lxWorkerBoot': { buildWorkerSource: () => '' },
  })
  const releases = []
  const requests = []
  const host = createLxWorkerHost({ client: { request: opts => new Promise(resolve => {
    requests.push(opts)
    releases.push(() => resolve(ok({})))
  }) } })
  let active = true
  const jobs = []
  for (let i = 0; i < 6; i++) {
    const script = await host.load({ id: String(i), code: '' })
    jobs.push(script.requestMusicUrl('kg', {}, '128k', 8000, () => active))
    for (let id = 0; id < 24; id++) workers[i].message({ type: 'http', id, url: String(i) })
  }
  assert.equal(requests.length, 16)
  assert.equal(requests.filter(r => r.url === '0').length, 5)
  assert.ok(requests.every(r => r.timeout <= 4500))
  active = false
  for (const release of releases) release()
  await setImmediate()
  for (const worker of workers) worker.message({ type: 'call-res', id: 1, ok: true })
  await Promise.all(jobs)
  assert.equal(requests.length, 16)
  for (let i = 0; i < workers.length; i++) await host.dispose(String(i))
})
