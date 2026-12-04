/**
 * lx 脚本宿主工具层（纯 JS / ES5 风格，供 Web Worker 与 Rust 宿主共用）。
 *
 * 洛雪官方的 `lx.utils` 提供 crypto/buffer 两类能力，音源脚本大量依赖：
 *  - `lx.utils.buffer.from(str, 'utf-8' | 'base64' | 'hex')`
 *  - `lx.utils.buffer.bufToString(buf, 'utf-8' | 'base64' | 'hex')`
 *  - `lx.utils.crypto.md5(str)`
 *  - `lx.utils.crypto.aesEncrypt(buffer, mode, key, iv)`  mode 形如 'aes-128-ecb'
 *  - `lx.utils.crypto.randomBytes(n)`
 *
 * 早先这两个对象是空壳 `{ crypto: {}, buffer: {} }`，脚本一调用就 TypeError。
 * 有的脚本自己写了降级（xinghai 会退回 btoa），有的没有（杰翔的网易 eapi
 * 签名直接挂在 `utils.crypto.aesEncrypt` 上），于是同一批脚本在不同宿主上
 * 表现不一致 —— 这是「换了源还是取不到链」的隐藏原因之一。
 *
 * 这里只做同步实现：Web Crypto 是异步的，而脚本调用是同步的，用不了。
 */
export const LX_UTILS_SOURCE = String.raw`
/* 开头的分号不能省：上一句若以 } 结尾，紧跟左括号会被解析成函数调用表达式，
   真机上报的就是「(intermediate value)(intermediate value)」加载失败。 */
;(function (lx) {
  'use strict'

  /* ---------------- buffer ---------------- */

  function toBytes(v, enc) {
    if (v == null) return new Uint8Array(0)
    if (typeof v === 'string') {
      if (enc === 'base64') return b64dec(v)
      if (enc === 'hex') {
        var n = v.length >> 1, out = new Uint8Array(n)
        for (var i = 0; i < n; i++) out[i] = parseInt(v.substr(i * 2, 2), 16)
        return out
      }
      return utf8enc(v)
    }
    if (v instanceof ArrayBuffer) return new Uint8Array(v)
    if (v && v.buffer instanceof ArrayBuffer) return new Uint8Array(v.buffer, v.byteOffset || 0, v.byteLength)
    if (Object.prototype.toString.call(v) === '[object Array]') return new Uint8Array(v)
    return new Uint8Array(0)
  }

  function utf8enc(s) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s)
    var out = [], i, c
    for (i = 0; i < s.length; i++) {
      c = s.charCodeAt(i)
      if (c < 0x80) out.push(c)
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63))
      else if (c >= 0xd800 && c <= 0xdbff) {
        var c2 = s.charCodeAt(++i)
        var cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00)
        out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63))
      } else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
    }
    return new Uint8Array(out)
  }

  function utf8dec(b) {
    if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(b)
    var s = '', i = 0, c
    while (i < b.length) {
      c = b[i++]
      if (c < 0x80) s += String.fromCharCode(c)
      else if (c < 0xe0) s += String.fromCharCode(((c & 31) << 6) | (b[i++] & 63))
      else if (c < 0xf0) s += String.fromCharCode(((c & 15) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63))
      else {
        var cp = ((c & 7) << 18) | ((b[i++] & 63) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63)
        cp -= 0x10000
        s += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023))
      }
    }
    return s
  }

  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

  function b64enc(b) {
    var s = '', i
    for (i = 0; i + 2 < b.length; i += 3) {
      var n = (b[i] << 16) | (b[i + 1] << 8) | b[i + 2]
      s += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63]
    }
    var rest = b.length - i
    if (rest === 1) {
      var n1 = b[i] << 16
      s += B64[(n1 >> 18) & 63] + B64[(n1 >> 12) & 63] + '=='
    } else if (rest === 2) {
      var n2 = (b[i] << 16) | (b[i + 1] << 8)
      s += B64[(n2 >> 18) & 63] + B64[(n2 >> 12) & 63] + B64[(n2 >> 6) & 63] + '='
    }
    return s
  }

  function b64dec(str) {
    var clean = String(str).replace(/[^A-Za-z0-9+/=]/g, '')
    var out = [], i, buf = 0, bits = 0
    for (i = 0; i < clean.length; i++) {
      var ch = clean.charAt(i)
      if (ch === '=') break
      var v = B64.indexOf(ch)
      if (v < 0) continue
      buf = (buf << 6) | v
      bits += 6
      if (bits >= 8) {
        bits -= 8
        out.push((buf >> bits) & 0xff)
      }
    }
    return new Uint8Array(out)
  }

  function hexenc(b) {
    var s = '', i
    for (i = 0; i < b.length; i++) s += (b[i] < 16 ? '0' : '') + b[i].toString(16)
    return s
  }

  function bufToString(buf, enc) {
    var b = toBytes(buf)
    if (enc === 'base64') return b64enc(b)
    if (enc === 'hex') return hexenc(b)
    return utf8dec(b)
  }

  /* ---------------- md5 ---------------- */

  var MD5_S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21]
  var MD5_K = (function () {
    var k = [], i
    for (i = 0; i < 64; i++) k[i] = (Math.abs(Math.sin(i + 1)) * 4294967296) | 0
    return k
  })()

  function md5(str) {
    var b = typeof str === 'string' ? utf8enc(str) : toBytes(str)
    var len = b.length
    var withPad = new Uint8Array((((len + 8) >> 6) + 1) << 6)
    withPad.set(b)
    withPad[len] = 0x80
    var bitLen = len * 8
    withPad[withPad.length - 8] = bitLen & 0xff
    withPad[withPad.length - 7] = (bitLen >>> 8) & 0xff
    withPad[withPad.length - 6] = (bitLen >>> 16) & 0xff
    withPad[withPad.length - 5] = (bitLen >>> 24) & 0xff

    var a0 = 0x67452301, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476
    var m = new Int32Array(16), i, j

    for (i = 0; i < withPad.length; i += 64) {
      for (j = 0; j < 16; j++) {
        m[j] = withPad[i + j * 4] | (withPad[i + j * 4 + 1] << 8) |
          (withPad[i + j * 4 + 2] << 16) | (withPad[i + j * 4 + 3] << 24)
      }
      var a = a0, bb = b0, c = c0, d = d0
      for (j = 0; j < 64; j++) {
        var f, g
        if (j < 16) { f = (bb & c) | (~bb & d); g = j }
        else if (j < 32) { f = (d & bb) | (~d & c); g = (5 * j + 1) & 15 }
        else if (j < 48) { f = bb ^ c ^ d; g = (3 * j + 5) & 15 }
        else { f = c ^ (bb | ~d); g = (7 * j) & 15 }
        var tmp = d
        d = c
        c = bb
        var sum = (a + f + MD5_K[j] + m[g]) | 0
        bb = (bb + ((sum << MD5_S[j]) | (sum >>> (32 - MD5_S[j])))) | 0
        a = tmp
      }
      a0 = (a0 + a) | 0
      b0 = (b0 + bb) | 0
      c0 = (c0 + c) | 0
      d0 = (d0 + d) | 0
    }

    function w(x) {
      var s = ''
      for (var q = 0; q < 4; q++) s += ((x >>> (q * 8)) & 0xff).toString(16).padStart(2, '0')
      return s
    }
    return w(a0) + w(b0) + w(c0) + w(d0)
  }

  /* ---------------- AES ---------------- */

  var SBOX = [
    0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
    0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
    0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
    0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
    0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
    0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
    0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
    0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
    0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
    0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
    0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
    0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
    0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
    0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
    0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
    0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16
  ]
  var RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36]

  function xtime(x) { return ((x << 1) ^ ((x & 0x80) ? 0x1b : 0)) & 0xff }

  function expandKey(key) {
    var nk = key.length >> 2
    var nr = nk + 6
    var w = new Array(4 * (nr + 1))
    var i, t
    for (i = 0; i < nk; i++) {
      w[i] = [key[i * 4], key[i * 4 + 1], key[i * 4 + 2], key[i * 4 + 3]]
    }
    for (i = nk; i < 4 * (nr + 1); i++) {
      t = w[i - 1].slice()
      if (i % nk === 0) {
        t.push(t.shift())
        t[0] = SBOX[t[0]]; t[1] = SBOX[t[1]]; t[2] = SBOX[t[2]]; t[3] = SBOX[t[3]]
        t[0] ^= RCON[(i / nk) - 1]
      } else if (nk > 6 && i % nk === 4) {
        t[0] = SBOX[t[0]]; t[1] = SBOX[t[1]]; t[2] = SBOX[t[2]]; t[3] = SBOX[t[3]]
      }
      w[i] = [w[i - nk][0] ^ t[0], w[i - nk][1] ^ t[1], w[i - nk][2] ^ t[2], w[i - nk][3] ^ t[3]]
    }
    return { w: w, nr: nr }
  }

  function encryptBlock(inp, out, off, ks) {
    var s = [inp[off], inp[off + 1], inp[off + 2], inp[off + 3],
      inp[off + 4], inp[off + 5], inp[off + 6], inp[off + 7],
      inp[off + 8], inp[off + 9], inp[off + 10], inp[off + 11],
      inp[off + 12], inp[off + 13], inp[off + 14], inp[off + 15]]
    var w = ks.w, nr = ks.nr, r, i
    for (i = 0; i < 4; i++) for (var j = 0; j < 4; j++) s[i * 4 + j] ^= w[i][j]
    for (r = 1; r <= nr; r++) {
      for (i = 0; i < 16; i++) s[i] = SBOX[s[i]]
      var t = s.slice()
      /* ShiftRows：第 r 行左移 r 字节。这里 s 是列主序（s[列*4+行]），
         所以 s[c*4+r] = old[((c+r)%4)*4 + r] —— 位移发生在列下标上 */
      for (i = 0; i < 4; i++) {
        for (j = 0; j < 4; j++) s[i * 4 + j] = t[((i + j) % 4) * 4 + j]
      }
      if (r !== nr) {
        for (i = 0; i < 4; i++) {
          var a0 = s[i * 4], a1 = s[i * 4 + 1], a2 = s[i * 4 + 2], a3 = s[i * 4 + 3]
          s[i * 4] = xtime(a0) ^ xtime(a1) ^ a1 ^ a2 ^ a3
          s[i * 4 + 1] = a0 ^ xtime(a1) ^ xtime(a2) ^ a2 ^ a3
          s[i * 4 + 2] = a0 ^ a1 ^ xtime(a2) ^ xtime(a3) ^ a3
          s[i * 4 + 3] = xtime(a0) ^ a0 ^ a1 ^ a2 ^ xtime(a3)
        }
      }
      for (i = 0; i < 4; i++) for (j = 0; j < 4; j++) s[i * 4 + j] ^= w[r * 4 + i][j]
    }
    for (i = 0; i < 16; i++) out[off + i] = s[i]
  }

  /**
   * mode 形如 'aes-128-ecb' / 'aes-256-cbc'，也接受裸的 'ecb'/'cbc'
   * （部分脚本按 lx 老版本约定只传 'ecb'，密钥长度自己决定轮数）。
   */
  function aesEncrypt(data, mode, key, iv) {
    var m = String(mode || 'aes-128-cbc').toLowerCase()
    var useCbc = m.indexOf('cbc') >= 0
    var kb = toBytes(key)
    /* 密钥长度交给实际字节数决定：128/192/256 都能对上 */
    if (kb.length !== 16 && kb.length !== 24 && kb.length !== 32) {
      var want = 16
      var mm = m.match(/aes-([0-9]+)/)
      if (mm) want = parseInt(mm[1], 10) / 8
      kb = kb.slice(0, want)
      while (kb.length < want) kb = new Uint8Array([].slice.call(kb).concat([0]))
    }
    var ks = expandKey(kb)
    var input = toBytes(data)
    /* PKCS7：与 node crypto / lx 官方行为一致 */
    var pad = 16 - (input.length % 16)
    var buf = new Uint8Array(input.length + pad)
    buf.set(input)
    for (var p = 0; p < pad; p++) buf[input.length + p] = pad

    var out = new Uint8Array(buf.length)
    var prev = iv ? toBytes(iv) : new Uint8Array(16)
    for (var i = 0; i < buf.length; i += 16) {
      if (useCbc) {
        for (var k = 0; k < 16; k++) buf[i + k] ^= prev[k]
      }
      encryptBlock(buf, out, i, ks)
      if (useCbc) prev = out.slice(i, i + 16)
    }
    return out.buffer
  }

  function randomBytes(n) {
    var b = new Uint8Array(n)
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(b)
    else for (var i = 0; i < n; i++) b[i] = Math.floor(Math.random() * 256)
    return b.buffer
  }

  lx.utils = lx.utils || {}
  lx.utils.buffer = {
    from: function (v, enc) { return toBytes(v, enc) },
    bufToString: bufToString,
    concat: function () {
      var total = 0, i, arr = []
      for (i = 0; i < arguments.length; i++) { var b = toBytes(arguments[i]); arr.push(b); total += b.length }
      var out = new Uint8Array(total), off = 0
      for (i = 0; i < arr.length; i++) { out.set(arr[i], off); off += arr[i].length }
      return out
    }
  }
  lx.utils.crypto = {
    md5: md5,
    aesEncrypt: aesEncrypt,
    randomBytes: randomBytes
  }
})((typeof self !== 'undefined' ? self : globalThis).lx)
`
