import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { compileFunction } from 'node:vm'
import ts from 'typescript'

const { outputText } = ts.transpileModule(
  readFileSync(new URL('../src/lib/desktopLyrics.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021 } },
)

function fixture(userAgent, pending = ['prev']) {
  const received = []
  const requests = []
  let notify
  const deps = {
    './bridge': { bridge: {
      isDesktop: true, isTauri: true,
      invoke: async name => {
        requests.push(name)
        if (name === 'take_taskbar_play') {
          if (pending[0] !== 'playpause') return false
          pending.shift()
          return true
        }
        assert.equal(name, 'take_taskbar_actions')
        assert.ok(notify, '取走冷启动操作前必须已经订阅')
        return pending.splice(0)
      },
    } },
    '@tauri-apps/api/event': { listen: async (name, fn) => {
      assert.equal(name, 'taskbar://pending')
      notify = fn
      return () => { notify = undefined }
    } },
  }
  const exports = {}
  compileFunction(outputText, ['exports', 'require', 'navigator'])(exports, id => deps[id], { userAgent })
  const listen = () => exports.desktopLyrics.onTaskbarAction(action => received.push(action))
  return { received, pending, requests, listen, takePlay: exports.desktopLyrics.takeTaskbarPlay,
    wake: () => notify?.({ payload: null }) }
}

test('任务栏冷启动播放交给首次加载，订阅后只执行余下命令', async () => {
  const { received, takePlay, listen } = fixture('Windows NT 10.0', ['playpause', 'next', 'playpause'])
  assert.equal(await takePlay(), true)
  const off = listen()
  await setImmediate()
  off()
  assert.deepEqual(received, ['next', 'playpause'])
})

test('Windows 任务栏先恢复冷启动操作，连续点击保持顺序，重复通知不重复执行', async () => {
  const { received, pending, takePlay, listen, wake } = fixture('Windows NT 10.0')
  assert.equal(await takePlay(), false)
  const off = listen()
  await setImmediate()
  assert.deepEqual(received, ['prev'])
  pending.push('playpause', 'next', 'lyrics')
  wake()
  wake()
  await setImmediate()
  assert.deepEqual(received, ['prev', 'playpause', 'next', 'lyrics'])
  off()
  pending.push('next')
  wake()
  await setImmediate()
  assert.deepEqual(pending, ['next'])
})

test('其他平台不请求 Windows 任务栏命令', async () => {
  const { received, requests, takePlay, listen } = fixture('Macintosh')
  assert.equal(await takePlay(), false)
  const off = listen()
  await setImmediate()
  off()
  assert.deepEqual(requests, [])
  assert.deepEqual(received, [])
})
