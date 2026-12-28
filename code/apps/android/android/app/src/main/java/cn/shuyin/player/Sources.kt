package cn.shuyin.player

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.URLDecoder

/**
 * 音源脚本清单（`sources.json`）。
 *
 * 与桌面端同一套约定：**只认清单里的 code**，不扫目录、不认散落的 .js。
 * 好处是「加/删音源」只有导入与删除两条路，用户不会因为手改文件而得到半生效状态。
 *
 * 安卓这边额外做一件事：首次启动时把打包进 APK 的 `assets/sources.json`
 * 落成初始清单——也就是桌面端已经导入过的那几个音源，装完就能直接放歌，
 * 不用在手机上再找一遍脚本。
 */
object Sources {
    private val manifest: File get() = File(Sy.sourcesDir, "sources.json")
    private val assetSeed = "sources.json"

    private fun load(): JSONArray {
        val f = manifest
        if (!f.exists()) {
            seed()
            if (!f.exists()) return JSONArray()
        }
        return try {
            JSONObject(f.readText()).optJSONArray("sources") ?: JSONArray()
        } catch (_: Exception) {
            JSONArray()
        }
    }

    /** 首次启动：把内置清单复制到数据目录。已经有清单就不动，绝不覆盖用户的导入。 */
    private fun seed() {
        if (manifest.exists()) return
        try {
            val text = Sy.app.assets.open(assetSeed).bufferedReader().use { it.readText() }
            // 校验一下确实是合法清单再落盘，坏档比没有更麻烦
            JSONObject(text).optJSONArray("sources") ?: return
            manifest.writeText(text)
        } catch (_: Exception) {
            // 没打包内置清单也正常（纯净版）：直接给一份空清单
            try { manifest.writeText("""{"version":1,"sources":[]}""") } catch (_: Exception) {}
        }
    }

    private fun save(arr: JSONArray) {
        Sy.sourcesDir.mkdirs()
        val tmp = File(Sy.sourcesDir, "sources.json.tmp")
        tmp.writeText(JSONObject().put("version", 1).put("sources", arr).toString())
        if (!tmp.renameTo(manifest)) {
            manifest.writeText(tmp.readText())
            tmp.delete()
        }
    }

    /** 前端要的形状：`path` 是合成地址（`…/sources.json#名字`），sourceManager 拿它算 id */
    fun list(): JSONArray {
        val arr = load()
        val out = JSONArray()
        val base = manifest.absolutePath
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            out.put(
                JSONObject()
                    .put("path", "$base#${o.optString("name")}")
                    .put("name", o.optString("name"))
                    .put("code", o.optString("code"))
            )
        }
        return out
    }

    fun importText(nameIn: String, code: String): String {
        if (code.isBlank()) throw IllegalStateException("脚本内容为空")
        val name = nameIn.ifBlank { guessName(code) ?: "未命名音源" }
        val arr = load()
        // 同名覆盖：用户改完版本再导入一次，不该出现两个同名音源
        var replaced = false
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            if (o.optString("name") == name) {
                arr.put(i, JSONObject().put("name", name).put("code", code))
                replaced = true
                break
            }
        }
        if (!replaced) arr.put(JSONObject().put("name", name).put("code", code))
        save(arr)
        return name
    }

    /**
     * 从「其他应用打开」送进来的文件导入。
     *
     * 文件由 MainActivity 落到 cache/inbox（content:// 的 Uri 在跨线程/跨进程之后
     * 未必还能读，先拷一份最稳），这里只负责解码 + 入库。
     *
     * 编码：洛雪音源脚本绝大多数是 UTF-8，但国内流传的改版里有 GBK 的。
     * 按「解出来含替换符 U+FFFD」判断 UTF-8 失败，再退回 GB18030。
     */
    fun importFile(path: String, nameIn: String): String {
        val f = File(path)
        if (!f.exists()) throw IllegalStateException("文件已经不在了")
        if (f.length() > 4L * 1024 * 1024) {
            throw IllegalStateException("这个文件太大（${f.length() / 1024}KB），不像是音源脚本")
        }
        val bytes = f.readBytes()
        if (bytes.isEmpty()) throw IllegalStateException("文件是空的")
        val utf8 = String(bytes, Charsets.UTF_8)
        val code = if (utf8.contains('\uFFFD')) String(bytes, charset("GB18030")) else utf8
        /* 导完就把暂存文件清掉：它只是搬运工，留着只会堆缓存 */
        val name = importText(nameIn.substringBeforeLast('.'), code)
        try { f.delete() } catch (_: Exception) {}
        return name
    }

    fun importUrl(url: String, nameIn: String): String {
        val fetchUrl = normalizeSourceDownloadUrl(url)
        val res = Http.request(fetchUrl, timeoutMs = 20_000)
        val status = res.optInt("status")
        if (status !in 200..299) throw IllegalStateException("下载脚本失败：HTTP $status")
        val code = res.optString("body")
        val fallback = url.substringBefore('?').substringBefore('#').substringAfterLast('/')
            .let { runCatching { URLDecoder.decode(it, "UTF-8") }.getOrDefault(it) }
            .substringBeforeLast(".js", "")
        val name = nameIn.ifBlank { fallback.ifBlank { "导入的音源" } }
        return importText(name, code)
    }

    /** GitHub / Gitee 文件页不能直接当脚本下载，转换为 raw 地址。 */
    private fun normalizeSourceDownloadUrl(raw: String): String {
        val s = raw.trim()
        val schemeEnd = s.indexOf("://")
        if (schemeEnd < 0) return s
        val scheme = s.substring(0, schemeEnd).lowercase()
        if (scheme != "http" && scheme != "https") return s
        val rest = s.substring(schemeEnd + 3).substringBefore('#')
        val pathPart = rest.substringBefore('?')
        val slash = pathPart.indexOf('/')
        if (slash < 0) return s
        val host = pathPart.substring(0, slash).lowercase()
        val seg = pathPart.substring(slash + 1).split('/').filter { it.isNotEmpty() }
        if (seg.size < 5 || !seg[2].equals("blob", true)) return s
        val tail = seg.drop(4).joinToString("/")
        if (tail.isBlank()) return s
        return when (host) {
            "github.com", "www.github.com" -> "$scheme://raw.githubusercontent.com/${seg[0]}/${seg[1]}/${seg[3]}/$tail"
            "gitee.com", "www.gitee.com" -> "$scheme://gitee.com/${seg[0]}/${seg[1]}/raw/${seg[3]}/$tail"
            else -> s
        }
    }

    fun delete(path: String) {
        val name = path.substringAfterLast('#')
        val arr = load()
        val keep = JSONArray()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            if (o.optString("name") != name) keep.put(o)
        }
        save(keep)
    }

    /** 从脚本头部的 `@name` 注释里猜名字（洛雪音源的通用约定） */
    private fun guessName(code: String): String? {
        val m = Regex("@name\\s+(.+)").find(code.take(2000)) ?: return null
        return m.groupValues[1].trim().take(40)
    }

    /* ---- 从 GitHub / Gitee 仓库目录批量导入 ---- */

    private data class RepoTarget(val host: String, val repo: String, val api: String)

    /** 分支名百分号编码，和桌面 Rust 端 repo_query_escape 一致 */
    private fun queryEscape(s: String): String {
        val out = StringBuilder()
        for (b in s.toByteArray(Charsets.UTF_8)) {
            val c = b.toInt() and 0xFF
            if (c in 48..57 || c in 65..90 || c in 97..122 || c == 45 || c == 95 || c == 46 || c == 126) {
                out.append(c.toChar())
            } else {
                out.append('%').append(String.format("%02X", c))
            }
        }
        return out.toString()
    }

    /** 网页链接 / contents API 链接 → (平台, owner/repo, API 地址) */
    private fun parseRepoUrl(raw: String): RepoTarget {
        val s = raw.trim()
        val i = s.indexOf("://")
        if (i < 0) throw IllegalStateException("请输入 http(s) 开头的仓库链接")
        val scheme = s.substring(0, i).lowercase()
        if (scheme != "http" && scheme != "https") throw IllegalStateException("请输入 http(s) 开头的仓库链接")
        val rest0 = s.substring(i + 3).substringBefore('#')
        val q = rest0.substringAfter('?', "")
        val rest = rest0.substringBefore('?')
        val slash = rest.indexOf('/')
        if (slash < 0) throw IllegalStateException("链接里没有仓库路径")
        val host = rest.substring(0, slash).lowercase()
        val seg = rest.substring(slash + 1).split('/').filter { it.isNotEmpty() }

        fun build(hostName: String, repoName: String, sub: List<String>, ref: String?): RepoTarget {
            val base = if (hostName == "github") {
                "https://api.github.com/repos/$repoName/contents/"
            } else {
                "https://gitee.com/api/v5/repos/$repoName/contents/"
            }
            val a = base + sub.joinToString("/")
            val url = when {
                !ref.isNullOrBlank() -> "$a?ref=${queryEscape(ref)}"
                q.isNotBlank() -> "$a?$q"
                else -> a
            }
            return RepoTarget(hostName, repoName, url)
        }

        when (host) {
            "github.com", "www.github.com" -> {
                if (seg.size < 2) throw IllegalStateException("请给出 GitHub 仓库链接，例如 https://github.com/用户名/仓库名")
                val repoName = "${seg[0]}/${seg[1]}"
                var ref: String? = null
                var sub = emptyList<String>()
                if (seg.size > 2) {
                    if (seg[2] == "tree" || seg[2] == "blob") {
                        if (seg.size > 3) { ref = seg[3]; sub = seg.drop(4) }
                    } else {
                        sub = seg.drop(2)
                    }
                }
                return build("github", repoName, sub, ref)
            }
            "api.github.com" -> {
                if (seg.size < 4 || seg[0] != "repos" || seg[3] != "contents") {
                    throw IllegalStateException("这不像 GitHub contents API 链接")
                }
                return build("github", "${seg[1]}/${seg[2]}", seg.drop(4), null)
            }
            "gitee.com", "www.gitee.com" -> {
                if (seg.firstOrNull() == "api" && seg.getOrNull(1) == "v5") {
                    if (seg.size < 6 || seg[2] != "repos" || seg[5] != "contents") {
                        throw IllegalStateException("这不像 Gitee contents API 链接")
                    }
                    return build("gitee", "${seg[3]}/${seg[4]}", seg.drop(6), null)
                }
                if (seg.size < 2) throw IllegalStateException("请给出 Gitee 仓库链接，例如 https://gitee.com/用户名/仓库名")
                val repoName = "${seg[0]}/${seg[1]}"
                var ref: String? = null
                var sub = emptyList<String>()
                if (seg.size > 2) {
                    if (seg[2] == "tree" || seg[2] == "blob") {
                        if (seg.size > 3) { ref = seg[3]; sub = seg.drop(4) }
                    } else {
                        sub = seg.drop(2)
                    }
                }
                return build("gitee", repoName, sub, ref)
            }
            else -> throw IllegalStateException("目前只支持 GitHub / Gitee 仓库链接")
        }
    }

    /** 列目录：只收 .js 文件，最多 30 个。返回 {host, repo, items:[{name,url}]} */
    fun listRepo(url: String): JSONObject {
        val t = parseRepoUrl(url)
        val headers = mapOf(
            "User-Agent" to "shuyin/0.2",
            "Accept" to if (t.host == "github") "application/vnd.github+json" else "application/json"
        )
        val res = Http.request(t.api, headers = headers, timeoutMs = 20_000)
        val status = res.optInt("status")
        if (status !in 200..299) {
            throw IllegalStateException("读取仓库目录失败：HTTP $status（仓库需要是公开的，链接也可能写错了）")
        }
        val body = res.optString("body")
        val entries = try {
            JSONArray(body)
        } catch (_: Exception) {
            val msg = try { JSONObject(body).optString("message") } catch (_: Exception) { "" }
            throw IllegalStateException("仓库目录读取失败：${msg.ifBlank { "返回的不是合法目录列表" }}")
        }
        val items = JSONArray()
        for (i in 0 until entries.length()) {
            val o = entries.optJSONObject(i) ?: continue
            if (o.optString("type") != "file") continue
            val name = o.optString("name").trim()
            if (!name.lowercase().endsWith(".js")) continue
            val dl = o.optString("download_url").ifBlank { o.optString("raw_link") }.trim()
            if (!dl.startsWith("http://") && !dl.startsWith("https://")) continue
            items.put(JSONObject().put("name", name).put("url", dl))
            if (items.length() >= 30) break
        }
        return JSONObject().put("host", t.host).put("repo", t.repo).put("items", items)
    }

    /** 批量下载入库。返回 {names:[...], errors:[...]}，部分失败照样报成功那几个。 */
    fun importRepo(url: String, selectedNames: Set<String>): JSONObject {
        if (selectedNames.isEmpty()) throw IllegalStateException("请至少选择一个音源脚本")
        val allItems = listRepo(url).optJSONArray("items") ?: JSONArray()
        val items = JSONArray()
        for (i in 0 until allItems.length()) {
            val it = allItems.optJSONObject(i) ?: continue
            if (selectedNames.contains(it.optString("name"))) items.put(it)
        }
        if (items.length() == 0) throw IllegalStateException("没有找到选中的音源脚本，请重新预览后再试")
        val names = JSONArray()
        val errors = JSONArray()
        for (i in 0 until items.length()) {
            val it = items.optJSONObject(i) ?: continue
            val name = it.optString("name")
            val src = it.optString("url")
            try {
                val res = Http.request(src, timeoutMs = 20_000)
                val status = res.optInt("status")
                if (status !in 200..299) { errors.put("$name：HTTP $status"); continue }
                val code = res.optString("body")
                if (code.length > 2 * 1024 * 1024) { errors.put("$name：脚本超过 2MB"); continue }
                if (!code.contains("lx.") && !code.contains("EVENT_NAMES")) {
                    errors.put("$name：这不像洛雪音源脚本")
                    continue
                }
                names.put(importText(name.substringBeforeLast('.'), code))
            } catch (e: Exception) {
                val why = e.message ?: "未知错误"
                errors.put("$name：$why")
            }
        }
        if (names.length() == 0 && errors.length() > 0) {
            val all = (0 until errors.length()).joinToString("；") { errors.optString(it) }
            throw IllegalStateException("全部导入失败：$all")
        }
        return JSONObject().put("names", names).put("errors", errors)
    }
}
