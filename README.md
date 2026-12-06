# 疏音 · ShuYin

> 疏影横斜，澄澈之音。

一个本地优先的音乐播放器：读你自己的曲库，接你自己在各平台的账号，配上专业音效。
没有推荐瀑布流、没有开屏广告、不上传你的文件。

**官网：<https://shuyin.pages.dev/>**

| | 版本 | 形态 |
|---|---|---|
| Windows | `1.0.4` | Tauri 2 + Rust 后端（rodio + symphonia），安装包约 6 MB |
| Android 手机 / 平板 | `1.0.4` | Kotlin + WebView 壳，约 4 MB |
| Android 车机 | `1.0.4` | 同壳横向版（`cn.shuyin.player.car`，可与手机版共存） |
| iPhone | `1.0.4` | 同一套 Tauri 壳，未签名 IPA，需自签名 |
| macOS | `1.0.4` | Apple 芯片与 Intel 通用，与 Windows 同架构 |

## 下载

**推荐从官网下载**：<https://shuyin.pages.dev/#download>（页面永远指向最新一版，不用自己找）

也可以直接到发行版页拿安装包：

- Gitee（国内主源）：<https://gitee.com/ghpgitee/shuyin-update/releases>
- GitHub（备用）：<https://github.com/Kaikal/shuyin/releases>

文件名规则：

| 文件 | 说明 |
|---|---|
| `shuyin-android-<版本>.apk` | Android 手机 / 平板 |
| `shuyin-car-<版本>.apk` | Android 车机（横向布局，包名 `cn.shuyin.player.car`） |
| `shuyin-windows-<版本>.exe` | Windows 安装包（未签名，SmartScreen 提示「未知发布者」时选「更多信息 → 仍要运行」） |
| `shuyin-ios-<版本>.ipa` | iPhone 未签名包（Sideloadly / 爱思助手 / AltStore 自签，7 天有效期） |
| `shuyin-macos-<版本>.dmg` | macOS 未签名包（首次打开右键 →「打开」） |

## 最近更新

**1.0.4**（2026-12-06）

- 修复部分安卓机型「歌自己停了、按播放也没反应」：播放器在准备阶段卡死时，25 秒内自动识别、换源重载，后台也会接上下一首，不再永远停在那里
- 弱网缓冲不会被误判成卡死：断网恢复后照常续播；换歌、停止时也不会再被卡死的播放器拖住

**1.0.3**（2026-12-06）

- 暂停时灵动岛 / 锁屏不再误显示「正在播放」：启动恢复暂停态时不再偷偷拉起音频输出
- 在线曲目被服务端提前掐断时不再一首接一首地连跳，先按同一首断点续播，连断两次才接下一首
- 强制更新现在真的拦得住：Esc、点遮罩、右上角关闭全部失效，重启应用仍会继续提示

## 功能

**本地播放**

- 扫描本机音乐目录，支持 MP3 / AAC / M4A / FLAC / WAV / OGG / Opus，读取内嵌标签、封面与内嵌歌词
- 本地歌单、收藏、上次播放位置与播放队列，退出再进能接上
- 歌词：优先同目录 `.lrc`，其次内嵌歌词，都没有时走在线歌词源兜底
- 下载与离线缓存：音频存 `Music/疏音`、歌词存 `Download/疏音`（安卓），桌面存应用数据目录（可自选）

**在线**

- 内置网易云、QQ 音乐、酷狗、酷我四家，扫码或短信登录**你自己的账号**；音源脚本可自行导入扩展
- 在线搜索、歌单广场、平台歌单同步与「为你推荐」每日混排
- 取链三级兜底：上次可用平台 → 本平台多档音质 → 跨平台重搜；30 秒试听片段会被识别并跳过
- 换平台重试、断网自动续取，失败绝不写进缓存

**播放体验**

- 沉浸播放页：黑胶转盘、逐行滚动歌词、封面色取调，手机上左右翻页切换歌词
- 音效：五段图形均衡器（60 / 230 / 910 / 3.6k / 14k Hz）+ 声道平衡 + 前置增益，另有 3D 旋转、宽广环绕、耳机增强、现场四种空间音效，可与均衡器叠加
- 频谱可视化（桌面贴边层 / 手机播放页自绘）
- 定时关闭：按墙钟计时，或「播完本曲」停

**歌词与系统集成**

- Windows：桌面歌词浮窗、音乐桌面（嵌进壁纸层的播放器）、全局媒体键、系统「正在播放」
- Android：悬浮歌词、状态栏歌词、灵动岛（挖孔胶囊）、锁屏全屏播放页（息屏直接接管）、通知栏与锁屏播控
- iPhone：画中画桌面歌词、灵动岛 Live Activity、系统「正在播放」与锁屏播控、音频中断后自动恢复
- 三端同一套界面与操作逻辑，差异收敛在原生桥后面

**同步**

- 云同步：账号、歌单、收藏、设置、音源脚本打包成一个 `sync.json` 上传，换设备「从云端恢复」
- 不登录也完全可用，同步只是可选能力

**主题**

- 浅色 / 深色 / 跟随系统，内置疏影、清浅、月黄昏三套主题
- 自定义主题参数实时预览，JSON 导入导出与校验

**多端**

- 平板按大屏重新排版：内容列居中、列表与字号放大、横屏播放页左右两栏
- 车机版为横向大尺寸按钮布局，适配车载触屏

## 目录结构

```
code/
  packages/
    core/            # 纯 TS：曲目模型、扫描结果、播放队列状态机
    lx-provider/     # 各平台接口适配（搜索 / 歌单 / 取链 / 登录）
    theme-engine/    # 主题 Token、内置主题、校验与导入导出
  apps/
    desktop/         # Tauri 2 + React 19 + Vite，桌面 / iPhone / macOS 与安卓共用的前端
    android/         # Kotlin 壳：WebView + media3 播放服务 + 悬浮窗 / 锁屏页 / 灵动岛
    mobile/          # 早期 React Native 壳（已停用，仅留档）
    site/            # 官网静态页 + 发版脚本（与 App 无依赖，单独部署）
docs/                # 设计与实施文档
template/            # 设计规范与原型
```

## 本地开发

```bash
cd code
pnpm install
pnpm dev:desktop        # 只跑前端（浏览器预览）
pnpm tauri dev          # 带 Rust 后端的完整窗口
```

## 构建

### Windows

```bash
cd code/apps/desktop
pnpm build:installer    # NSIS 安装包 → src-tauri/target/release/bundle/nsis
pnpm build:app          # 仅 exe，不打安装包
```

> 不要用裸 `cargo build --release` 出包。Tauri 2 的生产资源内嵌由 `custom-protocol` feature 控制，缺它时会去加载 `devUrl`，双击直接 `ERR_CONNECTION_REFUSED`。

### Android

前端先打进壳的 assets，再交给 Gradle：

```bash
cd code/apps/android
./build-web.sh                                  # 前端 → android/app/src/main/assets/www
cd android
./gradlew assemblePhoneRelease assembleCarRelease
```

产物在 `android/app/build/outputs/apk/{phone,car}/release/`。

### iOS / macOS

走 GitHub Actions（`.github/workflows/ios-build.yml`、`macos-build.yml`）：push 到 `main`
且改动命中 `code/apps/desktop/src-tauri/**`、`code/apps/desktop/src/**`、`code/packages/**`
时自动出未签名 IPA / DMG，到 Actions 页面下载。

### 官网与发版

```bash
cd code/apps/site
node build-site.mjs                            # dist/site（页面）+ dist/release（安装包，ASCII 名）
python code/apps/site/tools/publish-gitee.py   # 安装包传到 Gitee Releases
```

## 版本号

发版时这几处要一起改，漏一处会出现「安装包版本和界面里显示的不一致」：

1. `code/apps/desktop/package.json`
2. `code/apps/desktop/src-tauri/tauri.conf.json`
3. `code/apps/desktop/src-tauri/Cargo.toml`
4. `code/apps/android/android/app/build.gradle`（`versionName` 同步，`versionCode` 每次递增）

界面上「关于」显示的是原生 `app_version`，不需要在这里手写。
发完包记得同步 `code/apps/site/downloads.json` 与更新清单 `version.json`（tag 用 `v<版本>`）。

## 技术要点

- **音频不经 `<audio>` 标签**：桌面走 Rust（`rodio` + `symphonia`），安卓走 media3 `ExoPlayer`；前端只发命令、读状态，两端命令集保持一致
- **音效三端同构**：五段 RBJ biquad + 声道平衡 + 前置增益 + 空间音效，Kotlin 与 Rust 用同一套系数公式，避免两端听感不一致
- **一套前端三种壳**：差异收敛在 `lib/bridge.ts` 的 `invoke` 之后，业务代码不判平台
- **云端只做同步**：登录与文件存储走腾讯云开发，不上传音频文件
- **后台续播**：原生内嵌 QuickJS 跑同一批音源脚本，前台 JS 被系统冻结时也能取链接歌

## 说明与边界

本项目是**播放器**，不是音乐来源：

- 不提供、不存储、不分发任何音乐内容与音源；
- 在线功能需登录**你自己在各平台的账号**，能听什么取决于该账号的权限，以各平台服务条款为准；
- 在线接口来自各平台公开服务，若接口调整可能导致功能不可用，请以本地播放能力为准；
- 请在有合法权限的前提下使用，因使用方式产生的后果由使用者自行承担。

## 反馈

- 官网：<https://shuyin.pages.dev/>
- GitHub Issues：<https://github.com/Kaikal/shuyin/issues>
- Gitee（发布仓）：<https://gitee.com/ghpgitee/shuyin-update>

Issue 请附上：

1. 系统与版本号（`设置 → 关于` 里的 `v*`）；
2. 复现步骤，以及是本地曲目还是在线曲目；
3. 与同步相关的，说明登录邮箱与最近一次操作（时间点），便于对照服务端日志。

## 开源协议

代码以 [Apache License 2.0](LICENSE) 发布。

协议只覆盖**本项目的代码**：不含任何音频内容，也不含各平台的音乐数据。
上一条「说明与边界」同样适用于协议授权范围。
