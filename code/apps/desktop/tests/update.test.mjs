// node --experimental-strip-types --experimental-test-module-mocks --test tests/update.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { openIosUpdate } from '../src/lib/iosUpdateOpen.ts'

test('iPhone 更新按钮直接调用 opener 插件的内置浏览器', async () => {
  let fallback = 0
  const calls = []
  const win = {
    open: () => { fallback++; return null },
    location: { assign: () => { fallback++ } },
  }
  await openIosUpdate('https://shuyin.pages.dev/#download', async (cmd, args) => {
    calls.push({ cmd, args })
  }, win)
  assert.deepEqual(calls, [{
    cmd: 'plugin:opener|open_url',
    args: { url: 'https://shuyin.pages.dev/#download', with: 'inAppBrowser' },
  }])
  assert.equal(fallback, 0)
})

test('旧 iOS 壳缺少 opener 时回退到当前 WebView', async () => {
  let assigned = ''
  const win = {
    open: () => null,
    location: { assign: url => { assigned = url } },
  }
  await openIosUpdate('https://shuyin.pages.dev/#download', async () => {
    throw new Error('unknown command')
  }, win)
  assert.equal(assigned, 'https://shuyin.pages.dev/#download')
})
