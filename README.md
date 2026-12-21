<p align="center">
  <img src="docs/images/logo.png" alt="疏音 ShuYin" width="110" height="110" />
</p>

<p align="center">
  <b>疏音 · ShuYin</b><br />
  <sub>一个同时支持本地曲库与四家在线平台的音乐播放器</sub>
</p>

<div align="center">

[![Version](https://img.shields.io/badge/version-1.0.7-blue.svg)](https://shuyin.pages.dev/#download)
[![License](https://img.shields.io/github/license/Kaikal/shuyin)](https://github.com/Kaikal/shuyin/blob/main/LICENSE)
[![Tauri](https://img.shields.io/badge/Tauri-2-24C8DB.svg)](https://tauri.app/)
[![React](https://img.shields.io/badge/React-19-61DAFB.svg)](https://react.dev/)
[![Rust](https://img.shields.io/badge/Rust-rodio%20%2B%20symphonia-000000.svg)](https://www.rust-lang.org/)
[![Kotlin](https://img.shields.io/badge/Kotlin-Media3%20ExoPlayer-7F52FF.svg)](https://kotlinlang.org/)

[官网](https://shuyin.pages.dev/)
·
[快速下载](#快速下载)
·
[核心能力](#核心能力)
·
[本地开发](#本地开发)
·
[反馈](https://github.com/Kaikal/shuyin/issues)

</div>

---

## 项目简介

疏音是一个本地优先的音乐播放器，同时支持本地曲库与网易云音乐、QQ 音乐、酷狗、酷我四家在线平台。

在线部分直接对接各平台的公开接口，**每日推荐同步的是登录账号在平台官网看到的那一份**，而非公共推荐流；播放地址获取兼容洛雪音源脚本，并支持解析洛雪歌单文件（`.lxmc`）。本地部分提供曲库扫描、标签与封面读取、歌词匹配与歌词文件导出。

歌词与封面等资源不随曲库上传，云同步为可选功能且仅同步配置数据。

> [!NOTE]
> 疏音是播放器，不提供、不存储、不分发任何音乐内容，仓库内也不内置任何音源脚本。在线内容均通过用户自行登录的平台账号获取，可播放范围取决于该账号的权限。

## 快速下载

> [!TIP]
> - **官网**：<https://shuyin.pages.dev/#download> — 页面始终指向最新版本。
> - **Gitee**（国内主源）：<https://gitee.com/ghpgitee/shuyin-update/releases>
> - **GitHub**（备用）：<https://github.com/Kaikal/shuyin/releases>

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| **Windows** | `shuyin-windows-<版本>.exe` | Tauri 2 + Rust 后端，约 6 MB。未签名，SmartScreen 提示「未知发布者」时选择「更多信息 → 仍要运行」。 |
| **Android 手机 / 平板** | `shuyin-android-<版本>.apk` | Kotlin + WebView 壳，约 4 MB。首次安装需允许「安装未知来源应用」。 |
| **Android 车机** | `shuyin-car-<版本>.apk` | 横屏大按钮布局，包名 `cn.shuyin.player.car`，可与手机版共存。 |
| **iPhone** | `shuyin-ios-<版本>.ipa` | 未签名包，需自行签名（Sideloadly / 爱思助手 / AltStore），免费 Apple ID 签名有效期 7 天。 |
| **macOS** | `shuyin-macos-<版本>.dmg` | Apple 芯片与 Intel 通用。未签名，首次打开需右键选择「打开」。 |

> [!NOTE]
> 各端版本号各自独立演进，数字之间不具备横向可比性。

## 展示

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/player-android.png" alt="Android 播放页" />
    </td>
    <td width="50%" align="center">
      <img src="docs/images/home-tablet.png" alt="平板首页" />
    </td>
  </tr>
  <tr>
    <td align="center"><strong>Android 播放页</strong><br />逐行滚动歌词、实时音质与缓存状态</td>
    <td align="center"><strong>平板大屏</strong><br />内容列居中，播放页左右两栏</td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/player-car.png" alt="车机播放页" />
    </td>
    <td width="50%" align="center">
      <img src="docs/images/settings-android.png" alt="设置页" />
    </td>
  </tr>
  <tr>
    <td align="center"><strong>车机横屏</strong><br />大按钮布局，适配车载触屏</td>
    <td align="center"><strong>设置</strong><br />主题、音效与在线音源清单</td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/queue-desktop.png" alt="桌面端播放队列" />
    </td>
    <td width="50%" align="center">
      <img src="docs/images/queue-mobile.png" alt="移动端播放列表" />
    </td>
  </tr>
  <tr>
    <td align="center"><strong>桌面端</strong><br />歌词与播放队列同屏，支持拖拽排序</td>
    <td align="center"><strong>移动端队列</strong><br />长按拖动排序，点按移除</td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/images/lockscreen-android.png" alt="Android 锁屏播放页" />
    </td>
    <td width="50%" align="center">
      <img src="docs/images/shade-android.png" alt="通知栏与音源状态" />
    </td>
  </tr>
  <tr>
    <td align="center"><strong>锁屏播放页</strong><br />息屏状态下直接接管播放控制</td>
    <td align="center"><strong>通知栏与音源状态</strong><br />媒体控制、下载完成与音源加载结果</td>
  </tr>
</table>

## 核心能力

| 模块 | 说明 |
| --- | --- |
| **四平台在线播放** | 网易云音乐、QQ 音乐、酷狗、酷我。支持单曲搜索、歌单搜索与详情、热门歌单、排行榜、每日推荐、我的歌单、评论与楼层回复。全部对接各平台公开接口。 |
| **每日推荐同步** | 网易云、QQ 音乐、酷狗三家取自各平台登录态的每日推荐接口，与 App 内所见一致；酷我采用官方飙升榜结合按天洗牌，详见下文。 |
| **洛雪音源兼容** | 支持导入洛雪音源脚本（文件 / 链接 / 代码 / 仓库目录），完整实现 `lx` 宿主契约与 `lx.utils` 能力，提供音源体检与外联域名公示。 |
| **洛雪歌单解析** | 支持解析 `.lxmc` 歌单文件（含 gzip 与明文两种形态、新旧两种结构），导入后为可直接播放的在线曲目；同时支持 JSON / TXT / CSV / M3U / M3U8 / PLS 通用歌单文件与本地曲库匹配。 |
| **歌词获取与导出** | 歌词按「本地同名 `.lrc` → 内嵌标签 → 平台接口 → lrclib.net」顺序获取，可导出为标准 `.lrc` 文件。 |
| **本地曲库** | 支持扫描音乐文件夹、全盘扫描与指定目录三种方式，读取标签、封面与内嵌歌词，提供增量扫描与无效文件过滤。 |
| **播放与队列** | 播放队列状态机（顺序 / 单曲 / 随机）、拖拽排序、跨列表连播、上次播放位置恢复、播放缓存与自动配额回收。 |
| **音效** | 五段图形均衡器（60 / 230 / 910 / 3.6k / 14k Hz）、声道平衡、前置增益，以及 3D 旋转 / 宽广环绕 / 耳机增强 / 现场四种空间音效。 |
| **系统集成** | Windows 桌面歌词浮窗与全局媒体键；Android 悬浮歌词、状态栏歌词、灵动岛与锁屏播放页；iPhone 画中画歌词与 Live Activity。 |
| **多端形态** | Windows、macOS、Android 手机与平板、Android 车机、iPhone，同一套界面与操作逻辑。 |

## 平台支持

搜索、歌单、排行榜、每日推荐、歌词、封面与评论全部对接各平台自有接口（`music.163.com` / `y.qq.com` / `kugou.com` / `kuwo.cn`）。音源脚本仅负责最后一步的播放地址获取，与洛雪的分工一致。

| 能力 | 网易云音乐 | QQ 音乐 | 酷狗 | 酷我 |
| --- | --- | --- | --- | --- |
| 单曲搜索 | ✅ | ✅ | ✅ | ✅ |
| 歌单搜索 | ✅ | ✅ | ✅ | ✅ |
| 歌单详情 | ✅ | ✅ | ✅ | ✅ |
| 热门歌单（歌单广场） | ✅ | ✅ | ✅ | ✅ |
| 排行榜 | ✅ 65 个 | ✅ 4 组 | ✅ 25 个 | ✅ 树形分组 |
| **每日推荐** | ✅ 登录态 · 官方接口 | ✅ 登录态 · 官方接口 | ✅ 登录态 · 官方接口 | ⚠️ 非官方日推，见下文 |
| 我的歌单 / 收藏 | ✅ | ✅ | ✅ | ✅ |
| 歌词 | ✅ | ✅ | ✅ | ✅ |
| 封面 | ✅ | ✅ | ✅ | ✅ |
| 评论（含楼层回复） | ✅ | ✅ | ✅ | ✅ |
| 登录方式 | 扫码 / 官方登录窗 | 短信验证码 | 短信验证码 | 官方登录窗 |

登录使用用户本人账号，凭证仅保存在本机，不上传也不中转，无需注册疏音账号。

登录入口按平台分别实现：网易云在桌面端提供二维码（移动端不显示二维码，因设备无法扫描自身屏幕）；QQ 音乐与酷狗使用应用内短信验证码；酷我使用官方登录窗。酷狗的网页登录窗签发的是网页凭证，调用云歌单接口固定返回 `20017`，因此该平台仅支持验证码登录路径。

### 每日推荐的数据来源

这是疏音与其他在线播放器的关键差异：**日推直接取自平台接口，取的是账号自身的那一份推荐，而非公共推荐流。**

| 平台 | 接口 | 说明 |
| --- | --- | --- |
| 网易云 | `music.163.com/api/v3/discovery/recommend/songs`（v2 兜底） | 登录态，未登录返回 `301` |
| QQ 音乐 | `musicu.fcg` → `RecommendFeed/get_recommend_feed` → `CgiGetDiss` | 两步调用，先取得当日 `disstid` 再取歌单内容 |
| 酷狗 | `gateway.kugou.com/everyday_song_recommend` | App 网关接口，依赖 `x-router` 请求头与安卓盐值签名 |
| 酷我 | 官方飙升榜 + 按天洗牌 | 非官方日推，见下文 |

未登录时该模块整体不显示，不以公共推荐内容替代。手机 App 未登录时本就没有每日推荐，若以公共推荐流顶替，用户与 App 端逐条比对后必然产生差异疑问。

**酷我是唯一的例外，且在界面上明确区分：**

酷我官方日推链路（波点 App 的 `bd-api.kuwo.cn`）仅接受合作方 AppId，产出的是所有用户共用的公共内容，与 App 内按账号计算的结果始终无法对应，该路径经排查后确认不可用。

当前的实现改用**酷我官方飙升榜**作为内容池，以 `日期 + uid` 为种子做确定性洗牌后取 30 首：

- 当日多次刷新结果不变，跨日自动更换
- 登录后种子包含 uid，不同账号结果不同
- 界面上该模块名称为「每日推荐 · 酷我飙升榜」，不与官方日推混淆
- 无需登录即可使用

## 洛雪音源

洛雪音源脚本是一段 JavaScript。疏音实现了洛雪的宿主契约，导入后即可参与播放地址获取。

导入方式位于「设置 → 在线音源」：

| 方式 | 说明 |
| --- | --- |
| **选择脚本文件** | 选择 `.js` 脚本，支持多选。 |
| **从链接导入** | 脚本直链，或 GitHub / Gitee 仓库目录。仓库目录会先列出其中的 `.js` 文件供确认，再批量导入。 |
| **粘贴代码** | 直接粘贴脚本文本。 |

导入后的脚本以清单形式（`sources.json`）保存在应用数据目录，不扫描文件夹。目录中手动放置或修改 `.js` 文件不会生效，以此避免脚本内容被静默替换。界面会列出每个音源脚本主动请求的域名，并提供音源体检功能用于检测已失效的接口。

脚本提供两套执行宿主：

| 场景 | 宿主 | 原因 |
| --- | --- | --- |
| 前台播放 | Web Worker | 脚本以同步拼接与正则为主，在主线程执行会阻塞渲染；死循环可直接终止。 |
| 后台续播（Android / iOS） | 原生 QuickJS（Rust） | 系统会冻结前台 JS 运行，脚本在原生进程中执行，曲目结束仍可获取下一首地址。 |

`lx.utils` 中的 `md5`、`aesEncrypt`、`buffer` 已完整实现，主流音源脚本可直接运行。

支持的音质档位：`128k / 192k / 320k / flac / flac24bit / hires / atmos / atmos_plus / master`。高音质档位通常需要会员权限，第三方接口常返回 403 或空结果，因此取链过程会从请求档位逐级向下尝试，直至最低档位。

### 播放地址获取

三条并行路径同时进行，返回首个可用地址：

| 路径 | 行为 | 设计依据 |
| --- | --- | --- |
| **上次成功的平台** | 命中记录则直接复用 | 该歌曲此前从 QQ 获取成功过，优先复用可省去一轮失败尝试 |
| **本平台多档音质** | 音源并行，错开 320ms 启动；近期成功的音源优先，体检判定失效的排在最后 | 全并行实测慢于单发请求 |
| **跨平台重搜** | 搜索同名歌曲，按相似度排序后取链 | 原平台缺失的版本可能在其他平台存在 |

跨平台重搜的相似度评分规则如下，避免将版本不符的歌曲作为结果：

```
歌名精确        60 分
歌手命中        +28 分
歌手不匹配      −40 分
时长差 ±3 秒    +15 分
伴奏 / DJ 版    −45 分
版本不符        −70 分
及格线          68 分
```

分数达到 100 分以上的候选才允许优先返回，防止低相似度结果覆盖用户指定的原版。

此外：

- **宽松校验**：严格路径全部失败后重试一次。对探测超时但地址本身有效的情形予以放行并标记 `unverified`。洛雪不执行该校验，此处保留是为避免可用地址被误判为不可用。
- **试听片段识别**：实际时长不足声明时长一半且相差 40 秒以上时判定为试听片段，直接切换至下一平台。

## 洛雪歌单解析

洛雪导出的 `.lxmc` 文件可直接导入。文件内的歌曲带有平台直连 id，解析后转为在线曲目存入「我的歌单」，无需与本地曲库匹配，导入即可播放。

| 环节 | 实现方式 |
| --- | --- |
| **文件格式** | 非加密格式，为 gzip 压缩的 JSON（`{"type":"playList_v2","data":[…]}`）。 |
| **格式识别** | 按文件头（`1f 8b`）嗅探，不依赖扩展名。 |
| **压缩形态** | gzip 与明文 JSON 均支持。洛雪各版本导出的形态不一致，仅识别 gzip 会导致部分版本的歌单无法导入。 |
| **结构版本** | `playList_v2`（`data` 数组）与旧版 `playList`（平铺 `list`）均兼容。 |
| **JSON 导出** | 洛雪亦可导出为 `.json`，解析时先按洛雪结构识别，命中则直接建为在线歌单。 |
| **封面地址** | 洛雪导出的是平台原始 `picUrl`，其中部分仍为明文 http，统一升级为 `https://`，否则 iOS 上因 ATS 策略拦截而无法显示。 |
| **原始字段** | 保留 `strMediaMid`、数字 id 等原始字段，取链环节需要使用。 |

同时支持通用歌单文件导入，格式自动识别，无需修改扩展名：`JSON / TXT / CSV / M3U / M3U8 / PLS`，单文件上限 16 MB，文本文件自动识别 UTF-8 与 GBK。

该路径会与本地曲库匹配，匹配策略为五级递进：

```
路径命中 → 标题+歌手全等 → 标题全等 → 标题包含 → 二元组相似度
```

五级均未命中才判定为未匹配，避免将歌单内容关联到无关歌曲。界面分别列出已匹配与未匹配条目，未匹配清单可一键复制。

导入入口位于「歌单广场 → 导入歌单」，支持拖放文件，也可由其他应用通过「用疏音打开」传入。

## 歌词获取与导出

导出为标准 `.lrc` 文件，时间戳格式 `[mm:ss.xx]`，可与音频文件放置在同一目录。

歌词获取顺序：

| 顺序 | 来源 | 说明 |
| --- | --- | --- |
| 1 | **本地同名 `.lrc`** | 与音频同目录的文件（桌面端）。 |
| 2 | **内嵌歌词标签** | 音频文件内嵌的歌词标签（桌面端）。 |
| 3 | **平台歌词接口** | 在线曲目直接请求对应平台的歌词接口。 |
| 4 | **lrclib.net** | 本地无结果时的在线来源。 |

> [!NOTE]
> Android 端曲库来自系统媒体库，无法读取同目录 `.lrc` 文件，本地曲目的歌词走第 4 步在线获取；在线曲目不受影响。

自动获取路径会逐条校验候选结果：歌曲名需互含，时长偏差不超过 12%（下限 8 秒），优先采用带时间轴的版本。lrclib 的 `/api/get` 接口在库中无对应歌曲时会返回相近的另一首且不作提示，因此自动路径使用 `/api/search` 并执行上述校验。

导出相关：

- 入口：播放页下载弹层与右键菜单中的「下载歌词 .lrc」
- 文件名与音频一致，格式为 `歌手 - 歌名.lrc`
- 桌面端写入系统「下载」目录（可自定义）；Android 写入 `Download/疏音`（受分区存储限制，`.lrc` 无法写入 `Music/`）；iOS 写入「文件」App 下的 我的 iPhone → 疏音
- 播放页提供「在线搜索歌词」，可手动修改歌曲名与歌手后检索，也支持「重新匹配歌词」
- 歌词来源以角标标注：`本地 .lrc` / `内嵌歌词` / `在线歌词 · lrclib`，无时间轴时附加「· 无时间轴」

## 本地音乐

本地曲库无需联网或登录，扫描后即可播放。

支持格式：`MP3 / AAC / M4A / FLAC / WAV / OGG / OPUS`，Android 端额外支持 `WMA / APE`。

扫描方式：

| 方式 | 说明 |
| --- | --- |
| **扫描全部音乐** | 自动定位系统音乐文件夹。 |
| **全盘扫描** | 遍历所有磁盘，自动跳过系统目录。 |
| **添加文件夹** | 指定目录，支持外接存储。 |

增量扫描按文件修改时间与大小判断，文件未变更则跳过解析。扫描过程实时显示当前进度与已解析数量。

读取内容包括歌曲名、歌手、专辑、年份、音轨号、流派、时长、码率、采样率与封面。封面优先取内嵌图片，同时识别同目录下的 `cover.jpg` / `folder.png` / `front.jpg` 等同名图片。

以下文件不纳入曲库：无法解析出音频流的文件、时长不足 5 秒的文件，以及文件名包含「微信语音 / 通话录音 / 提示音」等特征且时长不足 5 分钟的文件。界面会显示被过滤的文件数量。

曲库之外提供本地歌单、收藏、播放历史与播放队列，退出应用后重新打开可恢复上次播放位置与队列内容。

## 与同类播放器的差异

| 维度 | 疏音 | 仅支持在线的播放器 | 仅支持本地的播放器 |
| --- | --- | --- | --- |
| **每日推荐来源** | 平台登录态官方接口 | 公共推荐流，各账号一致 | 无 |
| **未登录时的日推** | 模块整体不显示 | 通常提供公共推荐内容 | 无 |
| **洛雪音源脚本** | 支持导入，域名公开 | 一般为固定内置接口 | 不适用 |
| **洛雪歌单 `.lxmc`** | 支持导入并直接播放 | 不支持 | 不支持 |
| **通用歌单文件** | JSON / TXT / CSV / M3U / PLS，五级匹配 | 不支持 | 不支持 |
| **歌词导出** | 标准 `.lrc`，在线词条逐条校验 | 较少提供 | 不支持 |
| **取链失败处理** | 三级兜底、试听识别、宽松校验 | 直接报错并要求重试 | 不适用 |
| **音质档位** | 9 档，逐级向下尝试 | 通常固定单一档位 | 跟随文件本身 |
| **本地曲库** | 标签、封面、内嵌歌词、同名 `.lrc` | 多被忽略 | 支持 |
| **平台覆盖** | 网易云 / QQ / 酷狗 / 酷我 | 常见 1~2 家 | 无 |
| **跨平台形态** | Windows / macOS / Android / iPhone / 车机 / 平板 | 通常 1~2 端 | 多为单一端 |
| **音效** | 五段均衡 + 声道平衡 + 前置增益 + 四种空间音效 | 基础音量调节 | 无 |
| **歌词浮窗** | Windows 桌面 / Android 悬浮 / iOS 画中画 | 较少提供 | 无 |
| **是否需要注册** | 不需要 | 通常需要 | 不需要 |
| **内置音源** | 无，需用户自行导入 | 通常内置 | 不适用 |
| **用户文件** | 曲库仅存于本机，云同步为可选功能 | 不适用 | 存于本机 |
| **开源协议** | Apache-2.0 | 闭源 | 闭源或 GPL |

## 技术架构

一套前端代码，三种宿主外壳。平台差异统一收敛在 `lib/bridge.ts` 的 `invoke` 之后，业务代码不进行平台判断。

```
┌──────────────────────────────────────────────────────────────┐
│  前端  React 19 + Vite（Windows / macOS / Android / iPhone 通用） │
│    ├── packages/core         曲目模型 · LRC 解析 · 播放队列状态机   │
│    ├── packages/lx-provider  四平台接口 · 音源管理 · 取链降级链   │
│    └── packages/theme-engine 主题 Token · 校验 · 导入导出        │
└───────────────┬─────────────────────────────┬────────────────┘
                │                             │
     ┌──────────▼──────────┐       ┌──────────▼──────────┐
     │  Tauri 2 (Rust)     │       │  Android (Kotlin)    │
     │  · rodio+symphonia  │       │  · media3 ExoPlayer  │
     │  · SQLite 曲库       │       │  · MediaStore 曲库    │
     │  · QuickJS 音源宿主  │       │  · QuickJS 音源宿主    │
     │  · lofty 标签读取    │       │  · AudioProcessor     │
     └─────────────────────┘       └──────────────────────┘
```

关键设计选择：

| 选择 | 原因 |
| --- | --- |
| **音频不经 `<audio>` 标签** | 桌面端由 Rust（rodio + symphonia）解码，Android 端由 media3 ExoPlayer 播放。前端仅发送命令与读取状态，两端命令集保持一致。 |
| **音效实现三端同构** | 五段 RBJ biquad、声道平衡、前置增益与空间音效在 Kotlin 与 Rust 中使用同一套系数公式，避免两端听感差异。 |
| **频谱获取零权限** | 通过 ExoPlayer 的 `AudioProcessor` 旁路输出解码后的 PCM 进行 FFT，无需 `RECORD_AUDIO` 权限。 |
| **云端仅用于同步** | 同步内容为账号、歌单、收藏与设置，不上传音频文件。 |
| **不内置音源** | 音源脚本具备主动外联能力，因此不自动下载，并将外联域名向用户公开。 |

## 目录结构

```
code/
  packages/
    core/            # 纯 TS：曲目模型、LRC 解析、播放队列状态机
    lx-provider/     # 平台接口适配（搜索 / 歌单 / 取链 / 歌词）与音源管理
    theme-engine/    # 主题 Token、内置主题、校验与导入导出
  apps/
    desktop/         # Tauri 2 + React 19 + Vite，桌面 / iPhone / macOS 与 Android 共用的前端
      src-tauri/     # Rust：播放引擎、曲库、音源宿主（QuickJS）、平台登录窗
    android/         # Kotlin 壳：WebView + media3 播放服务 + 悬浮窗 / 锁屏页 / 灵动岛
    mobile/          # 早期 React Native 壳（已停用，仅留档）
    site/            # 官网静态页与发版脚本（与 App 无依赖，独立部署）
docs/                # 设计与实施文档、界面截图
template/            # 设计规范与原型
```

## 本地开发

```bash
cd code
pnpm install
pnpm dev:desktop        # 仅运行前端（浏览器预览）
pnpm tauri dev          # 启动带 Rust 后端的完整窗口
```

## 构建

### Windows

```bash
cd code/apps/desktop
pnpm build:installer    # NSIS 安装包 → src-tauri/target/release/bundle/nsis
pnpm build:app          # 仅生成 exe，不打安装包
```

> [!IMPORTANT]
> 不要使用裸 `cargo build --release` 产出安装包。Tauri 2 的生产资源内嵌由 `custom-protocol` feature 控制，缺失该 feature 会导致运行时加载 `devUrl`，双击直接报 `ERR_CONNECTION_REFUSED`。

### Android

前端资源先打包进壳的 assets，再交由 Gradle 构建：

```bash
cd code/apps/android
./build-web.sh                                  # 前端 → android/app/src/main/assets/www
cd android
./gradlew assemblePhoneRelease assembleCarRelease
```

产物位于 `android/app/build/outputs/apk/{phone,car}/release/`。

### iOS / macOS

通过 GitHub Actions 构建（`.github/workflows/ios-build.yml`、`macos-build.yml`）。推送至 `main` 且改动命中 `code/apps/desktop/src-tauri/**`、`code/apps/desktop/src/**`、`code/packages/**` 时自动产出未签名 IPA 与 DMG，可在 Actions 页面下载。

### 官网与发版

```bash
cd code/apps/site
node build-site.mjs                            # dist/site（页面）+ dist/release（安装包，ASCII 文件名）
python code/apps/site/tools/publish-gitee.py   # 上传安装包至 Gitee Releases
```

### 版本号

发布时以下位置需同步修改，否则会出现安装包版本与界面显示不一致：

1. `code/apps/desktop/package.json`
2. `code/apps/desktop/src-tauri/tauri.conf.json`
3. `code/apps/desktop/src-tauri/Cargo.toml`
4. `code/apps/android/android/app/build.gradle`（同步 `versionName`，`versionCode` 递增）

界面「关于」中显示的是原生 `app_version`，无需手动填写。发布后需同步 `code/apps/site/downloads.json` 与更新清单 `version.json`（tag 格式为 `v<版本>`）。

## 更新日志

**1.0.7**（2026-12-21）

- 修复 iOS 后台等源时偶发长时间静音：系统打断 / 别的 App 抢音频的「让路暂停」不再误记为用户暂停、不再杀掉后台自愈；对方让出音频后自动续上静默保活继续取链
- 修复音频中断后本来没在播、后台还在等源时不再恢复自愈的问题；等待期间中断看门狗也会在会话归还后续保活
- 修复换歌 / 等源期间锁屏或系统拖动进度条触发 seek 导致输出被暂停、进程被挂起、接歌拖到回前台才完成的问题
- 后台 relay 自愈不再依赖会被状态帧消费的 `ended` 标记，避免第二轮重试直接消失；重试时重新探测冷却中的音源，每轮只试 1 首并延长到 10 轮，减少连续跳歌与长时间停在暂停态
- 从链接导入音源支持直接粘贴 GitHub / Gitee 文件页面（`/blob/`，含中文百分号编码文件名）和 raw 直链，自动转换成真实 raw 地址下载
- 新增 GitHub Release 自动发布 workflow：四端 CI 完成后自动把安装包上传到对应版本 tag，不再停留在旧版本
- 修复酷我榜单 / 歌单歌曲在 iOS、安卓上封面全空白：`imgN.kwcdn.kuwo.cn` 证书与域名不匹配导致 WebView 拒载，统一改写到证书有效的 `imgN.kuwo.cn`（含旧数据兜底）
- 修复 iOS 后台播放结束后停住并异常跳过 18 首：后台音源宿主取链超时后重建 QuickJS 运行时并保留脚本启动阶段的异步等待者，星海令牌 Promise 不再永久卡死；混合失败不再当成「整首没货」连跳，试听 / 探活换源失败沿用原重试次数
- 版本号统一为 1.0.7，应用内更新保持强制更新

**1.0.6**（2026-12-20）

- 修复歌曲播放结束后自动接下一首却被 900ms「按住上一首」定时器误按暂停、之后无法续播的问题（iOS 播放完《主角》后停在暂停态）
- 修复部分歌曲取不到评论：QQ 音乐洛雪歌单按真实数字 songid 取评论；跨平台兜底曲目、搜索异常不再卡在「正在读取评论…」；网易云 / 酷我错误响应改为明确提示
- 修复顺序播放时洛雪歌单里酷狗歌曲取链失败被连续跳过（离人殇直接跳到青玉恋）：音源原料补齐 `_types` 各档位 hash，不再拿 128k hash 去要无损
- QQ 音乐搜索改用 musicu GET 主接口 + smartbox 联想兜底，不再频繁 500；搜索联想与搜索结果改成谁先回来先显示，单平台超时不再拖住整页
- 安卓：打开相机拍照不再打断音乐；暂停 / 结束 / 失败 / 定时关闭时立即释放音频焦点，自动续播先确认不抢占其他音频 App；迟到加载 / 暂停 / 恢复按代号作废，避免暂停状态打断抖音
- 版本号统一为 1.0.6，应用内更新保持强制更新

**1.0.5**（2026-12-19）

- 修复 iOS 后台/锁屏播放一会儿就停、自动接下一首失败：后台接歌不再原地重复同一批歌，取链超时不再被误判成断网，进程被系统回收后重开自动续播
- 后台断网或弱网恢复后自动续播同一首；等待重试期间回到前台按播放会立即重试当前曲，不再被吞掉
- 新增歌曲分享卡片与原平台链接、iOS 系统分享面板；歌单广场、评论与锁屏歌词同步改进
- 修复 QQ 音乐搜索请求失败 500；修复洛雪歌单里酷狗歌曲取不到评论与歌词
- 版本号统一为 1.0.5，应用内更新保持强制更新

**1.0.4**（2026-12-06）

- 修复部分 Android 机型播放中断后无法恢复的问题：播放器在准备阶段卡死时，25 秒内自动识别并换源重载，后台也能接续下一首
- 弱网缓冲不再被误判为卡死：网络恢复后正常续播；切歌与停止不再受卡死的播放器影响

**1.0.3**（2026-12-06）

- 暂停状态下灵动岛与锁屏不再错误显示「正在播放」：恢复暂停态时不再拉起音频输出
- 在线曲目被服务端提前断开时不再连续跳歌，改为先续播当前曲目，连续两次失败后才切至下一首
- 强制更新流程不可绕过：Esc、点击遮罩与右上角关闭均失效，重启应用后继续提示

## 反馈与贡献

Issue 与 PR 均欢迎提交。界面与交互细节多来自实际使用反馈，相关结论在代码注释中留有记录。

提交 Issue 时请附上：

1. 系统与版本号（「设置 → 关于」中的 `v*`）；
2. 复现步骤，以及问题出现在本地曲目还是在线曲目；
3. 若与同步相关，请说明登录邮箱与最近一次操作的时间点，便于对照服务端日志。

- 官网：<https://shuyin.pages.dev/>
- GitHub Issues：<https://github.com/Kaikal/shuyin/issues>
- Gitee Issues：<https://gitee.com/ghpgitee/shuyin/issues>

## 免责声明

本项目为播放器，不提供、不存储、不分发任何音乐内容，仓库内也不内置任何音源脚本。

- 洛雪音源脚本需由用户自行导入，脚本作者与脚本行为由使用者自行负责
- 在线功能需登录用户本人各平台账号，可播放内容取决于该账号权限，以各平台服务条款为准
- 在线接口来自各平台公开服务，接口调整可能导致相关功能不可用，此时应以本地播放能力为准
- 请在合法授权范围内使用，由此产生的后果由使用者自行承担

## 开源协议

代码以 [Apache License 2.0](LICENSE) 发布。

授权范围仅限本项目代码，不包含任何音频内容与各平台的音乐数据，上述免责声明同样适用于协议授权范围。
