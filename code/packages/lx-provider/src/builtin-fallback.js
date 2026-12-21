/**
 * @name 内置兜底音源
 * @description 四平台官方直连 + 同曲跨平台兜底：音源脚本全部失效时仍尽量出链，后台/锁屏接歌不中断
 * @version 1.0.0
 * @author 疏音
 * @license MIT
 *
 * 设计原则（2026-12-21）：
 *   1. 不依赖任何第三方聚合域名先试官方直连（酷狗手机 playInfo、酷我 nmobi/anti、
 *      网易免登录外层地址、QQ 接口），它们最不容易随「音源站跑路」一起失效；
 *   2. 官方直连失败时按歌名 + 歌手 + 时长搜同曲，换到酷我 / 酷狗 / 网易再取链，
 *      和洛雪音乐的前端跨平台兜底一个思路，但放在原生 QuickJS 里，后台 WebView
 *      冻结后照样能跑；
 *   3. 返回前先 HEAD 探活，避免把 HTML 错误页/空地址当成功（返回了也会被原生探活
 *      打回，但那样整条兜底就白白失败一次，不如在这里换下一个候选）。
 *
 * 兼容两种宿主：
 *   · 桌面/安卓前端 Web Worker（lx.request 只支持回调风格）；
 *   · iOS/macOS 原生 srchost（QuickJS，回调风格也可用）。
 * 所以这里统一用回调风格包 Promise，不直接 await lx.request。
 */
(function () {
  'use strict';

  var lx = globalThis.lx;
  if (!lx || !lx.request || !lx.on || !lx.send) throw new Error('播放器未提供 LX 音源接口');

  var UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36';
  var DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  var TOTAL_MS = 3200;
  var REQ_MS = 1900;
  var PROBE_MS = 1000;
  var MAX_JOBS = 4;
  var ALIASES = { qq: 'tx', tencent: 'tx', netease: 'wy', kuwo: 'kw', kugou: 'kg', migu: 'mg' };
  var searchCache = new Map();

  /* ------------------------------------------------------------------ */
  /* 基础工具                                                             */
  /* ------------------------------------------------------------------ */

  function qs(obj) {
    var out = [];
    Object.keys(obj || {}).forEach(function (k) {
      var v = obj[k];
      if (v === undefined || v === null) return;
      out.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
    });
    return out.join('&');
  }

  function first(obj, keys) {
    if (!obj || typeof obj !== 'object') return '';
    for (var i = 0; i < keys.length; i++) {
      var v = obj[keys[i]];
      if (v === undefined || v === null) continue;
      if (typeof v === 'string' || typeof v === 'number') {
        var s = String(v).trim();
        if (s && s !== '0') return s;
      }
    }
    return '';
  }

  function cleanText(v) {
    return String(v == null ? '' : v)
      .replace(/&nbsp;/gi, ' ')
      .replace(/[\u00a0\u3000]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function normTitle(v) {
    return cleanText(v)
      .toLowerCase()
      .replace(/吉它/g, '吉他')
      .replace(/（/g, '(')
      .replace(/）/g, ')')
      .replace(/【/g, '(')
      .replace(/】/g, ')')
      .replace(/\s+/g, '');
  }

  function baseTitle(v) {
    return normTitle(String(v == null ? '' : v).replace(/[（(【\[][^）)】\]]*[）)】\]]/g, ''));
  }

  function hasVersionSuffix(v) {
    return /[（(【\[]/.test(String(v == null ? '' : v));
  }

  function singerText(v) {
    if (Array.isArray(v)) {
      return v.map(function (x) {
        return typeof x === 'object' && x ? (x.name || x.singerName || '') : String(x || '');
      }).filter(Boolean).join('/');
    }
    if (v && typeof v === 'object') return String(v.name || v.singerName || '');
    return cleanText(v);
  }

  function normSinger(v) {
    return singerText(v)
      .split(/\s*[\/、,&＆;，]\s*/)
      .map(normTitle)
      .filter(Boolean)
      .sort()
      .join('|');
  }

  function secondsOf(v) {
    if (typeof v === 'string' && v.indexOf(':') >= 0) {
      var parts = v.trim().split(':');
      var sec = 0;
      for (var i = 0; i < parts.length; i++) sec = sec * 60 + (Number(parts[i]) || 0);
      return sec;
    }
    var n = Number(v) || 0;
    return n > 10000 ? n / 1000 : n;
  }

  function titleOf(info) {
    return cleanText(first(info, ['name', 'songname', 'songName', 'SONGNAME', 'SongName', 'title', 'fileName', 'filename']));
  }

  function artistOf(info) {
    var v = first(info, ['singer', 'singername', 'singerName', 'SingerName', 'artist', 'artistName', 'ARTIST', 'AARTIST', 'author_name']);
    if (!v && info && info.singer) v = singerText(info.singer);
    if (!v && info && info.artists) v = singerText(info.artists);
    return cleanText(v);
  }

  function albumOf(info) {
    var v = info && info.albumName;
    if (!v && info && info.album) v = typeof info.album === 'object' ? info.album.name : info.album;
    if (!v) v = first(info, ['album_name', 'ALBUM', 'albumname', 'album']);
    return cleanText(v);
  }

  function durationOf(info) {
    return secondsOf(first(info, ['interval', 'duration', 'DURATION', 'timeLength', 'timelength', 'songDuration']));
  }

  function isHttp(u) {
    return typeof u === 'string' && /^https?:\/\/[^\s"'<>]+$/i.test(u.trim());
  }

  function stripId(v, prefixes) {
    var s = String(v == null ? '' : v).trim();
    prefixes.forEach(function (p) {
      if (s.toUpperCase().indexOf(p) === 0) s = s.slice(p.length);
    });
    return s;
  }

  function idOf(source, info) {
    source = ALIASES[source] || source;
    var raw;
    if (source === 'kg') {
      raw = first(info, ['hash', 'Hash', 'FileHash', 'filehash', 'songmid', 'id']);
      return raw;
    }
    if (source === 'kw') {
      raw = first(info, ['rid', 'songmid', 'musicrid', 'MUSICRID', 'DC_TARGETID', 'id', 'hash']);
      return stripId(raw, ['MUSIC_']);
    }
    if (source === 'wy') {
      raw = first(info, ['songmid', 'id', 'songId', 'songid']);
      return stripId(raw, []);
    }
    if (source === 'tx') {
      raw = first(info, ['songmid', 'mid', 'strMediaMid', 'mediaMid', 'id', 'songId', 'songid']);
      return raw;
    }
    raw = first(info, ['songmid', 'songId', 'id', 'rid', 'hash']);
    return raw;
  }

  function headersOf(resp) {
    var out = {};
    var h = resp && resp.headers;
    if (!h || typeof h !== 'object') return out;
    Object.keys(h).forEach(function (k) { out[String(k).toLowerCase()] = String(h[k]); });
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* 网络：回调风格包 Promise（兼容 Worker 与 QuickJS）                    */
  /* ------------------------------------------------------------------ */

  function request(url, opts, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        reject(new Error('请求超时'));
      }, timeoutMs || REQ_MS);
      function done(err, resp) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          reject(err instanceof Error ? err : new Error(String(err && err.message ? err.message : err || '网络请求失败')));
          return;
        }
        if (!resp) {
          reject(new Error('空响应'));
          return;
        }
        var st = Number(resp.statusCode || resp.status || 0);
        if (st >= 400) {
          reject(new Error('HTTP ' + st));
          return;
        }
        resolve(resp);
      }
      try {
        lx.request(String(url), opts || {}, done);
      } catch (e) {
        done(e, null);
      }
    });
  }

  function get(url, headers, timeoutMs) {
    return request(url, { method: 'GET', headers: headers || { 'User-Agent': UA }, timeout: timeoutMs || REQ_MS }, (timeoutMs || REQ_MS) + 400);
  }

  function postForm(url, values, headers, timeoutMs) {
    var h = Object.assign({ 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' }, headers || {});
    return request(url, { method: 'POST', headers: h, body: qs(values), timeout: timeoutMs || REQ_MS }, (timeoutMs || REQ_MS) + 400);
  }

  function parseJson(body) {
    if (body && typeof body === 'object') return body;
    var s = String(body == null ? '' : body).replace(/^\uFEFF/, '').trim();
    if (!s) throw new Error('空 JSON');
    try {
      return JSON.parse(s);
    } catch (e) {
      throw new Error('JSON 解析失败');
    }
  }

  function getJson(url, headers, timeoutMs) {
    return get(url, headers, timeoutMs).then(function (r) { return parseJson(r.body); });
  }

  /* 酷我搜索接口返回的是单引号对象文本，转成合法 JSON 再用 JSON.parse（不 eval） */
  function searchJson(text) {
    if (typeof text !== 'string') return text;
    try { return JSON.parse(text); } catch (e) { /* fallthrough */ }
    var out = '';
    var i = 0;
    while (i < text.length) {
      var ch = text[i++];
      if (ch === "'" || ch === '"') {
        var quote = ch;
        var value = '';
        var closed = false;
        while (i < text.length) {
          ch = text[i++];
          if (ch === quote) { closed = true; break; }
          if (ch !== '\\') { value += ch; continue; }
          ch = text[i++];
          var simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '\\': '\\', "'": "'", '"': '"', '/': '/' };
          if (Object.prototype.hasOwnProperty.call(simple, ch)) value += simple[ch];
          else if ((ch === 'u' && /^[0-9a-f]{4}$/i.test(text.slice(i, i + 4))) || (ch === 'x' && /^[0-9a-f]{2}$/i.test(text.slice(i, i + 2)))) {
            var len = ch === 'u' ? 4 : 2;
            value += String.fromCharCode(parseInt(text.slice(i, i + len), 16));
            i += len;
          } else value += '\\' + ch;
        }
        if (!closed) throw new Error('搜索响应不完整');
        out += JSON.stringify(value);
      } else if (/[A-Za-z_]/.test(ch)) {
        var word = ch;
        while (i < text.length && /[A-Za-z_]/.test(text[i])) word += text[i++];
        out += ({ True: 'true', False: 'false', None: 'null' })[word] || word;
      } else out += ch;
    }
    return JSON.parse(out);
  }

  /* 从常见响应形状里取音频地址；字段名不固定的第三方接口也尽量兜住 */
  function pickUrl(o) {
    if (!o || typeof o !== 'object') return '';
    var paths = [
      ['url'], ['playUrl'], ['play_url'], ['music_url'], ['musicUrl'], ['src'], ['surl'],
      ['data', 'url'], ['data', 'playUrl'], ['data', 'play_url'], ['data', 'music_url'], ['data', 'surl'],
      ['data', 'data', 'url'], ['result', 'url'], ['hot', 'data', 'urls', '0', 'url'],
    ];
    for (var i = 0; i < paths.length; i++) {
      var v = o;
      for (var j = 0; j < paths[i].length; j++) {
        if (v == null) break;
        v = v[paths[i][j]];
      }
      if (isHttp(v)) return String(v).trim();
    }
    return '';
  }

  /* 返回地址前探一下：HEAD 200/206 且不是 HTML/JSON；个别 CDN 不认 HEAD 时放行给原生探活 */
  function probe(url, extraHeaders) {
    return new Promise(function (resolve) {
      var done = false;
      var timer = setTimeout(function () { finish(false); }, PROBE_MS + 300);
      function finish(ok) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(ok);
      }
      try {
        var headers = Object.assign({ 'User-Agent': UA }, extraHeaders || {});
        lx.request(String(url), { method: 'HEAD', headers: headers, timeout: PROBE_MS }, function (err, resp) {
          if (err || !resp) return finish(false);
          var st = Number(resp.statusCode || resp.status || 0);
          if (st === 405 || st === 501) return finish(true);
          if (st >= 400) return finish(false);
          var h = headersOf(resp);
          var ct = String(h['content-type'] || '').toLowerCase();
          if (/text\/html|application\/json|text\/plain|application\/xml|text\/javascript/.test(ct)) return finish(false);
          var len = Number(h['content-length'] || 0);
          if (len > 0 && len < 8192) return finish(false);
          finish(true);
        });
      } catch (e) {
        finish(false);
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* 官方/直连通道                                                        */
  /* ------------------------------------------------------------------ */

  function kgMatchHash(info, quality) {
    var out = [];
    function add(v) {
      if (typeof v !== 'string') return;
      var s = v.trim();
      if (/^[0-9a-f]{32}$/i.test(s) && out.indexOf(s) < 0) out.push(s);
    }
    var types = info && info._types;
    if (types && types[quality] && types[quality].hash) add(types[quality].hash);
    if (quality === 'flac' || quality === 'flac24bit' || quality === 'hires') {
      add(first(info, ['sqhash', 'SQFileHash', 'sqHash']));
      add(first(info, ['superhash', 'SuperFileHash']));
    } else if (quality === '320k' || quality === '192k') {
      add(first(info, ['320hash', 'HQFileHash']));
    }
    add(first(info, ['hash', 'Hash', 'FileHash', 'filehash', 'songmid', 'id']));
    return out;
  }

  function kgMobileHash(hash) {
    if (!hash) return Promise.reject(new Error('缺少酷狗 hash'));
    var url = 'https://m.kugou.com/app/i/getSongInfo.php?' + qs({ cmd: 'playInfo', hash: hash });
    return getJson(url, { 'User-Agent': UA, 'Referer': 'https://m.kugou.com/' }).then(function (j) {
      var u = j && (j.url || (j.backup_url && j.backup_url[0]));
      if (!isHttp(u)) throw new Error('酷狗 playInfo 没有地址');
      return String(u).trim();
    });
  }

  function kgMobile(info, quality) {
    var hashes = kgMatchHash(info, quality);
    if (!hashes.length) hashes = [idOf('kg', info)].filter(Boolean);
    var i = 0;
    function next() {
      if (i >= hashes.length) return Promise.reject(new Error('酷狗没有可用 hash'));
      var h = hashes[i++];
      return kgMobileHash(h).catch(next);
    }
    return next();
  }

  function kgWebApi(info) {
    var hash = idOf('kg', info);
    if (!hash) return Promise.reject(new Error('缺少酷狗 hash'));
    var mid = '';
    var hex = '0123456789abcdef';
    for (var i = 0; i < 32; i++) mid += hex[Math.floor(Math.random() * 16)];
    var dfid = '1' + Math.random().toString(16).slice(2, 10) + '9';
    var albumId = first(info, ['albumId', 'album_id', 'albumid', 'AlbumID']);
    var url = 'https://wwwapi.kugou.com/yy/index.php?' + qs({ r: 'play/getdata', hash: hash, album_id: albumId, dfid: dfid, mid: mid, platid: '4' });
    return getJson(url, {
      'User-Agent': UA,
      'Referer': 'https://www.kugou.com/',
      'Cookie': 'kg_mid=' + mid + '; kg_dfid=' + dfid + ';',
    }).then(function (j) {
      var d = j && j.data;
      var u = d && (d.play_url || d.play_backup_url || (d.audio_name && ''));
      if (!isHttp(u)) throw new Error('酷狗接口没有返回地址');
      return String(u).trim();
    });
  }

  function kwNmobiRid(rid, quality) {
    if (!rid) return Promise.reject(new Error('缺少酷我 rid'));
    var brs = (quality === 'flac' || quality === 'flac24bit' || quality === 'hires' || quality === 'master')
      ? ['2000kflac', '320kmp3', '128kmp3']
      : (quality === '320k' || quality === '192k' ? ['320kmp3', '128kmp3'] : ['128kmp3', '320kmp3']);
    var i = 0;
    function next() {
      if (i >= brs.length) return Promise.reject(new Error('酷我接口没有地址'));
      var br = brs[i++];
      var url = 'http://nmobi.kuwo.cn/mobi.s?' + qs({
        f: 'web', user: 0, source: 'kwplayerhd_ar_1.1.4.5_tianbao_T1A_qirui.apk',
        type: 'convert_url_with_sign', rid: rid, br: br,
      });
      return getJson(url, { 'User-Agent': UA }).then(function (j) {
        var d = j && (j.data || j);
        var u = d && (d.url || d.surl || j.url);
        if (isHttp(u)) return String(u).trim();
        throw new Error('酷我接口无地址');
      }).catch(next);
    }
    return next();
  }

  function kwAntiRid(rid) {
    if (!rid) return Promise.reject(new Error('缺少酷我 rid'));
    var url = 'https://antiserver.kuwo.cn/anti.s?' + qs({ type: 'convert_url', format: 'mp3', response: 'url', rid: 'MUSIC_' + rid });
    return get(url, { 'User-Agent': UA }).then(function (r) {
      var text = String(r.body || '').trim();
      var m = text.match(/https?:\/\/[^\s"'<>]+/i);
      if (!m) throw new Error('酷我 anti 无地址');
      return m[0].replace(/^http:\/\//i, 'https://');
    });
  }

  function wyOuterId(id) {
    if (!/^\d+$/.test(String(id || ''))) return Promise.reject(new Error('缺少网易云 id'));
    return Promise.resolve('https://music.163.com/song/media/outer/url?id=' + encodeURIComponent(String(id)) + '.mp3');
  }

  function wyQjqqId(id, quality) {
    if (!id) return Promise.reject(new Error('缺少网易云 id'));
    var levelMap = { '128k': 'standard', '192k': 'standard', '320k': 'exhigh', 'flac': 'lossless', 'flac24bit': 'lossless', 'hires': 'lossless', 'master': 'lossless' };
    var level = levelMap[quality] || 'exhigh';
    return postForm('https://metings.qjqq.cn/Song_V1', { url: String(id), level: level, type: 'json' }, { 'User-Agent': DESKTOP_UA }).then(function (r) {
      var j = parseJson(r.body);
      var u = pickUrl(j);
      if (!isHttp(u)) throw new Error('网易接口无地址');
      return u;
    });
  }

  function txXunhuisi(info) {
    var mid = idOf('tx', info);
    if (!mid) return Promise.reject(new Error('缺少 QQ songmid'));
    var url = 'https://api.xunhuisi.store/API/QQMusic/Song.php?' + qs({ mid: mid, type: 'json' });
    return getJson(url, { 'User-Agent': DESKTOP_UA }).then(function (j) {
      var u = (j && (j.music_url || j.url || (j.data && j.data.url))) || pickUrl(j);
      if (!isHttp(u)) throw new Error('QQ 接口无地址');
      return String(u).trim();
    });
  }

  function txOfficial(info, quality) {
    var mid = first(info, ['songmid', 'mid', 'id']);
    if (!mid) return Promise.reject(new Error('缺少 QQ songmid'));
    var media = first(info, ['strMediaMid', 'mediaMid', 'media_mid']) || mid;
    var prefixMap = { '128k': 'M500', '192k': 'M800', '320k': 'M800', 'flac': 'F000', 'flac24bit': 'RS01', 'hires': 'RS01', 'master': 'AIM00' };
    var extMap = { M500: 'mp3', M800: 'mp3', F000: 'flac', RS01: 'flac', AIM00: 'mflac' };
    var prefix = prefixMap[quality] || 'M500';
    var filename = prefix + media + '.' + (extMap[prefix] || 'mp3');
    var req = {
      req_0: {
        module: 'vkey.GetVkeyServer', method: 'CgiGetVkey',
        param: { filename: [filename], guid: String(Math.floor(Math.random() * 9000000000) + 1000000000), songmid: [mid], songtype: [0], uin: '0', loginflag: 1, platform: '20' },
      },
      loginUin: '0',
      comm: { uin: '0', format: 'json', ct: 24, cv: 0 },
    };
    return request('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': DESKTOP_UA, 'Referer': 'https://y.qq.com/' },
      body: JSON.stringify(req),
      timeout: REQ_MS,
    }, REQ_MS + 400).then(function (r) {
      var j = parseJson(r.body);
      var d = j && j.req_0 && j.req_0.data;
      var info0 = d && d.midurlinfo && d.midurlinfo[0];
      var purl = info0 && info0.purl;
      if (!purl) throw new Error('QQ 官方接口无地址');
      var sip = (d && d.sip && d.sip[0]) || 'https://dl.stream.qqmusic.qq.com/';
      if (sip.slice(-1) !== '/') sip += '/';
      return sip + purl;
    });
  }

  /* ------------------------------------------------------------------ */
  /* 同曲跨平台搜索（歌名 + 歌手 + 时长/专辑校验，避免放错版本）             */
  /* ------------------------------------------------------------------ */

  function sameCandidate(info, title, singer, duration, album) {
    var raw1 = titleOf(info);
    var raw2 = title;
    var t1 = normTitle(raw1);
    var t2 = normTitle(raw2);
    if (!t1 || !t2) return false;
    var titleOk = t1 === t2;
    if (!titleOk) {
      /*
       * 退一步：请求的是带版本后缀的歌（如「滴答 (吉他版)」），搜索第一名只有
       * 同歌手的无后缀原版且时长几乎一致。严格匹配全灭时允许它兜底，总比整首
       * 没声/直接跳过强；候选自己带 KTV/伴奏/片段后缀的仍然拒绝（不能被带偏）。
       */
      titleOk = hasVersionSuffix(raw1) && !hasVersionSuffix(raw2) && baseTitle(raw1) === t2;
    }
    if (!titleOk) return false;
    var s1 = normSinger(artistOf(info));
    var s2 = normSinger(singer);
    if (!s1 || !s2 || s1 !== s2) return false;
    var d1 = durationOf(info);
    var d2 = secondsOf(duration);
    if (d1 > 0 && d2 > 0 && Math.abs(d1 - d2) > (t1 === t2 ? 6 : 8)) return false;
    var a1 = normTitle(albumOf(info));
    var a2 = normTitle(album);
    if ((!d1 || !d2) && !(a1 && a2 && a1 === a2)) return false;
    return true;
  }

  function cachedSearch(key, fn) {
    var hit = searchCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.promise;
    var p = fn().catch(function (e) {
      searchCache.delete(key);
      throw e;
    });
    searchCache.set(key, { at: Date.now(), promise: p });
    return p;
  }

  function searchKw(info) {
    var title = titleOf(info);
    var artist = artistOf(info);
    if (!title) return Promise.reject(new Error('缺少歌名，无法跨平台搜索'));
    var keyword = (title + ' ' + artist).trim();
    return cachedSearch('kw|' + keyword, function () {
      var url = 'https://search.kuwo.cn/r.s?' + qs({
        all: keyword, ft: 'music', itemset: 'web_2013', client: 'kt', pn: 0, rn: 12, rformat: 'json', encoding: 'utf8',
      });
      return get(url, { 'User-Agent': UA }).then(function (r) {
        var data = searchJson(String(r.body || '').trim());
        var list = (data && (data.abslist || data.data)) || [];
        if (!Array.isArray(list)) list = [];
        for (var i = 0; i < list.length; i++) {
          var c = list[i] || {};
          var rid = stripId(first(c, ['MUSICRID', 'rid', 'DC_TARGETID', 'id']), ['MUSIC_']);
          if (!rid) continue;
          if (!sameCandidate(info, first(c, ['SONGNAME', 'NAME', 'name', 'songname']), first(c, ['ARTIST', 'artist', 'AARTIST']), first(c, ['DURATION', 'duration']), first(c, ['ALBUM', 'album']))) continue;
          return { rid: rid };
        }
        throw new Error('酷我搜索没有同曲');
      });
    });
  }

  function searchKg(info) {
    var title = titleOf(info);
    var artist = artistOf(info);
    if (!title) return Promise.reject(new Error('缺少歌名，无法跨平台搜索'));
    var keyword = (title + ' ' + artist).trim();
    return cachedSearch('kg|' + keyword, function () {
      var url = 'https://songsearch.kugou.com/song_search_v2?' + qs({ keyword: keyword, page: 1, pagesize: 15 });
      return getJson(url, { 'User-Agent': UA, 'Referer': 'https://www.kugou.com/' }).then(function (j) {
        var list = (j && j.data && j.data.lists) || [];
        for (var i = 0; i < list.length; i++) {
          var c = list[i] || {};
          var hash = first(c, ['FileHash', 'HQFileHash', 'SQFileHash', 'SuperFileHash', 'hash', 'Hash']);
          if (!hash) continue;
          if (!sameCandidate(info, first(c, ['SongName', 'songname', 'songName', 'FileName', 'filename', 'name']), first(c, ['SingerName', 'singername', 'singerName', 'singer']), first(c, ['Duration', 'duration', 'interval']), first(c, ['AlbumName', 'album_name', 'albumname', 'album']))) continue;
          return { hash: hash };
        }
        throw new Error('酷狗搜索没有同曲');
      });
    });
  }

  function searchWy(info) {
    var title = titleOf(info);
    var artist = artistOf(info);
    if (!title) return Promise.reject(new Error('缺少歌名，无法跨平台搜索'));
    var keyword = (title + ' ' + artist).trim();
    return cachedSearch('wy|' + keyword, function () {
      var url = 'https://music.163.com/api/search/get/web?' + qs({ s: keyword, type: 1, limit: 15, offset: 0 });
      return getJson(url, { 'User-Agent': UA, 'Referer': 'https://music.163.com/' }).then(function (j) {
        var list = (j && j.result && j.result.songs) || [];
        for (var i = 0; i < list.length; i++) {
          var c = list[i] || {};
          var id = first(c, ['songmid', 'id']);
          if (!id) continue;
          var singers = c.artists && c.artists.length ? c.artists.map(function (a) { return a && a.name; }).join('/') : (c.ar && c.ar.map(function (a) { return a && a.name; }).join('/'));
          var album = c.album && c.album.name;
          var dur = c.duration != null ? c.duration : (c.dt != null ? c.dt : 0);
          if (!sameCandidate(info, c.name, singers, dur, album)) continue;
          return { id: String(id) };
        }
        throw new Error('网易搜索没有同曲');
      });
    });
  }

  function sameViaKw(info, quality) {
    return searchKw(info).then(function (hit) {
      return kwNmobiRid(hit.rid, quality).catch(function () { return kwAntiRid(hit.rid); });
    });
  }

  function sameViaKg(info) {
    return searchKg(info).then(function (hit) { return kgMobileHash(hit.hash); });
  }

  function sameViaWy(info, quality) {
    return searchWy(info).then(function (hit) {
      return wyQjqqId(hit.id, quality).catch(function () { return wyOuterId(hit.id); });
    });
  }

  /* ------------------------------------------------------------------ */
  /* 候选列表 + 并发竞速                                                  */
  /* ------------------------------------------------------------------ */

  function buildCandidates(source, info, quality) {
    var out = [];
    function add(name, fn) {
      out.push({
        name: name,
        run: function () {
          return Promise.resolve().then(fn).catch(function (e) {
            throw new Error(name + ': ' + ((e && e.message) || String(e)));
          });
        },
      });
    }
    source = ALIASES[source] || source;
    if (source === 'kg') {
      add('kg-mobile', function () { return kgMobile(info, quality); });
      add('kg-webapi', function () { return kgWebApi(info); });
      add('same-kw', function () { return sameViaKw(info, quality); });
      add('same-kg', function () { return sameViaKg(info); });
      add('same-wy', function () { return sameViaWy(info, quality); });
    } else if (source === 'kw') {
      add('kw-nmobi', function () { return kwNmobiRid(idOf('kw', info), quality); });
      add('kw-anti', function () { return kwAntiRid(idOf('kw', info)); });
      add('same-kg', function () { return sameViaKg(info); });
      add('same-kw', function () { return sameViaKw(info, quality); });
      add('same-wy', function () { return sameViaWy(info, quality); });
    } else if (source === 'wy') {
      add('wy-outer', function () { return wyOuterId(idOf('wy', info)); });
      add('wy-qjqq', function () { return wyQjqqId(idOf('wy', info), quality); });
      add('same-kw', function () { return sameViaKw(info, quality); });
      add('same-kg', function () { return sameViaKg(info); });
      add('same-wy', function () { return sameViaWy(info, quality); });
    } else if (source === 'tx') {
      add('tx-xunhuisi', function () { return txXunhuisi(info); });
      add('tx-official', function () { return txOfficial(info, quality); });
      add('same-kw', function () { return sameViaKw(info, quality); });
      add('same-kg', function () { return sameViaKg(info); });
      add('same-wy', function () { return sameViaWy(info, quality); });
    } else {
      add('same-kw', function () { return sameViaKw(info, quality); });
      add('same-kg', function () { return sameViaKg(info); });
      add('same-wy', function () { return sameViaWy(info, quality); });
    }
    return out;
  }

  function race(candidates) {
    return new Promise(function (resolve, reject) {
      var next = 0;
      var active = 0;
      var done = false;
      var errors = [];
      var timer = setTimeout(function () {
        finish(new Error('内置兜底超时'));
      }, TOTAL_MS);
      function finish(err, url) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(url);
      }
      function pump() {
        if (done) return;
        while (active < MAX_JOBS && next < candidates.length) {
          (function (cand) {
            active++;
            cand.run().then(function (res) {
              if (done) return;
              var url = typeof res === 'string' ? res : (res && res.url);
              var headers = (res && res.headers) || {};
              if (!isHttp(url)) throw new Error('返回地址无效');
              return probe(url, headers).then(function (ok) {
                if (done) return;
                if (!ok) throw new Error('音频探活失败');
                active--;
                finish(null, url);
              });
            }).catch(function (e) {
              if (done) return;
              active--;
              errors.push((e && e.message) || String(e));
              if (next >= candidates.length && active === 0) {
                finish(new Error('内置兜底失败：' + errors.slice(0, 5).join('；')));
              } else {
                pump();
              }
            });
          })(candidates[next++]);
        }
        if (next >= candidates.length && active === 0) finish(new Error('没有可用候选项'));
      }
      pump();
    });
  }

  function resolveMusicUrl(source, info, quality) {
    source = ALIASES[source] || source;
    var q = quality || '320k';
    var cands = buildCandidates(source, info || {}, q);
    return race(cands);
  }

  /* ------------------------------------------------------------------ */
  /* 洛雪音源脚本入口                                                     */
  /* ------------------------------------------------------------------ */

  lx.on('request', function (payload) {
    if (!payload || payload.action !== 'musicUrl') return Promise.resolve('');
    var info = (payload.info && payload.info.musicInfo) || {};
    var quality = (payload.info && payload.info.type) || '320k';
    return resolveMusicUrl(payload.source, info, quality).then(function (url) {
      console.log('[内置兜底] ' + payload.source + ' ' + titleOf(info) + ' -> ok');
      return url;
    });
  });

  var sources = {};
  ['wy', 'tx', 'kw', 'kg', 'mg'].forEach(function (p) {
    sources[p] = {
      name: ({ wy: '网易云音乐', tx: 'QQ音乐', kw: '酷我音乐', kg: '酷狗音乐', mg: '咪咕音乐' })[p],
      type: 'music',
      actions: ['musicUrl'],
      qualitys: ['128k', '320k', 'flac'],
    };
  });
  lx.send('inited', { sources: sources });
})();
