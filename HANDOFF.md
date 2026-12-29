# 疏音项目交接

## 本轮交接 · 中文歌词显示

### 1. 当前总目标与验收标准

播放器默认离线显示简体中文歌词，可在「设置 → 界面 → 播放页 → 中文歌词」切换简体、繁体和原文，切换即时生效、重启保留，旧缓存无需重取，原文、导出和时间轴保持不变，含假名或谚文的整首歌词保留原样。

### 2. 已完成改动清单

下列路径以仓库根目录为准。开发及本机可运行的验收已经完成。未提交、未发布。

- `code/apps/desktop/package.json`、`code/pnpm-lock.yaml` 引入 opencc-js 1.4.2。`code/apps/desktop/public/opencc-notices.txt` 随包附带许可证。
- `code/apps/desktop/src/lib/lyricScript.ts` 中的 `readLyricScript`、`shouldConvertLyrics`、`displayLyrics` 负责默认值、整首语言判断、分方向按需加载词典、转换行副本。
- `code/apps/desktop/src/lib/useLyricDisplay.ts` 中的 `useLyricDisplay` 和 `useRenderedLyrics` 读取持久化偏好并丢弃过期转换。键 `KEYS.lyricScript` 定义于 `code/apps/desktop/src/lib/settings.ts`，加入 `code/apps/desktop/src/lib/backup.ts` 的备份清单。
- `code/apps/desktop/src/pages/SettingsPage.tsx` 在播放页设置区增加三选一，浏览器预览也显示界面分类。
- `code/apps/desktop/src/lib/PlayerProvider.tsx` 区分按曲目 ID 归属的原文和显示副本，统一推送当前时间轴和显示偏好，按文档引用去重，避免同首句漏推。iOS 接收显示文本及有变化的原文。`code/apps/desktop/src/components/Shell.tsx` 的 `usePeekLyric` 同步横滑预览。`code/apps/desktop/src/components/ImmersivePlayer.tsx` 的 `doDownloadLyrics` 沿用原文。
- `code/apps/desktop/src-tauri/Cargo.toml`、`code/apps/desktop/src-tauri/Cargo.lock` 添加 iOS 和测试依赖 ferrous-opencc 与 unicode-script。`code/apps/desktop/src-tauri/src/ios_media/lyric_script.rs` 实现 `LyricScript::apply` 及测试。`code/apps/desktop/src-tauri/src/ios_media.rs` 的 `lyric_timeline` 缓存原文，`bind_lyrics`、`spawn_fetch_lyrics` 绑定预取、磁盘和原生补取的歌词时应用偏好。
- `code/apps/desktop/tests/lyricScript.test.mjs` 覆盖三种偏好、旧 LRC 缓存、时间戳、原文不变、日语韩语保护和无时间轴歌词。

### 3. 已运行验证与真实结果

- 在 `code/apps/desktop` 运行 `.\node_modules\.bin\tsc.cmd -p . --noEmit` 成功，`node --experimental-strip-types --test tests/*.test.mjs` 共 23 项通过、0 失败。
- 在相同目录运行 `.\node_modules\.bin\vite.cmd build --base ./ --outDir ./src-tauri/target/lyric-display-web-check` 成功，确认许可证随包输出。提示 `Some chunks are larger than 500 kB after minification.`，两个词典独立按需加载，繁转简 109.07 kB，简转繁 1100.39 kB。
- 在 `code/apps/desktop/src-tauri` 使用已有 `target/recovery-check/windows-qa.ps1` 的 MSVC、SDK、目标目录和测试清单环境，执行 `cargo test --locked --offline --lib -- ios_media:: player:: db::tests` 共 73 项通过、0 失败。首次漏嵌入 `tests.manifest` 报 `0xc0000139, STATUS_ENTRYPOINT_NOT_FOUND`，补上项目规定的清单链接参数后已解决。未跑 iOS、Android 真机。
- 浏览器实际操作确认默认简体、快速切换、刷新后保留繁体、模拟播放页及播放条繁体转换、切回原文。预览已重置简体并停止开发服务。补齐横滑预览后重新通过类型检查、前端测试及构建。既有改动文件的 `git diff --check` 通过，仅 CRLF 提示。

### 4. 未完成事项与下一步第一条指令

无需重复开发。若继续做真机验收，第一条指令为「在已有的繁体歌词缓存下播放同一首歌，切换简体、繁体、原文，核对播放页和锁屏显示，确认时间轴与导出内容不变」。

1. 安卓检查横滑预览、悬浮窗、锁屏，桌面端检查独立歌词窗口。
2. iOS 在选定简体或繁体后锁屏自动切歌，覆盖预取命中、缓存命中、后台原生补取，检查灵动岛与画中画。Windows 已运行转换核心测试，未编译 Apple 平台专属桥接。
3. 如需发版，沿用现有平台构建流程。此次未修改安装包。

### 5. 关键约束与已排雷结论

不改变取词优先级，不清理旧歌词缓存，不写回转换内容。语言识别按整首判断，混合中日或中韩歌词将保留原文，纯汉字日文无法可靠区分。Windows 原生测试需要 `-C link-arg=/MANIFEST:EMBED -C link-arg=/MANIFESTINPUT:$PWD\tests.manifest`。原工作区有其他未提交改动，尤其是播放器、Shell、设置和本交接文档，勿覆盖。下方保留此前开发记录。

---

## 1. 当前总目标与验收标准

完成 Windows、macOS、iOS、Android 播放、曲库、队列和 Mac 更新、分享、签名流程。以原生构建及真机回归确认断点可恢复、手动暂停及定时停止不出声、跨曲不重复、离线卷不丢记录、更新状态与挂载结果一致。

截至 2026-12-28，Windows 锁文件测试和检查已通过，Android 35 模拟器手机及车机均通过，剩余 Apple 原生构建、四端真机和授权后的签名公证。以下最新进度优先于历史记录。

## 2. 已完成改动清单

### 本次核对与续接（2026-12-28）

实际 HEAD 为 `48b78db`（1.0.8.batch5），已包含 `60daedb` 的播放和 Mac 修复、`f804a0a` 的 Windows 测试清单、`ac5830d` 的 Mac 协议声明和 `48b78db` 的 lipo 参数修正。接手时另有 14 个未提交文件，涉及随机顺序、原生接续、来源标签和确认框等。保留既有修改、未跟踪文件和安装包。本次未提交、推送、改版本、改锁文件、触发远程构建或发布。

| 本次文件 | 关键符号与变化 |
| --- | --- |
| `code/apps/desktop/src-tauri/src/player.rs` | `take_next_prefetch` 在手动切到预告中的一首后同时核对下标和实际文件或直链，再按预告顺序消费。来源不同时清表。`set_prefetch` 拒绝向已换来源的同一曲目补入旧前缀。补充或更新来源冲突、随机顺序及起点滞后的测试。 |
| `code/apps/desktop/src/lib/playbackPolicy.ts`、`code/apps/desktop/src/lib/PlayerProvider.tsx` | `canAdvance` 接受等待确认的下标，事件与轮询忽略其他曲目的结束帧。`tailCatchUpIndex` 拒绝非整数下标，轮询不能用不匹配的尾帧跳过当前曲。 |
| `code/apps/desktop/tests/playbackPolicy.test.mjs` | 新增 4 项测试，覆盖随机回绕、顺序恢复、插入或移动下一首、交接前后曲终与来源切换。 |
| `code/apps/android/android/app/src/androidTest/java/cn/shuyin/player/PlaybackServiceTest.kt` | 新增 `testSameIndexFromAnotherSourceDiscardsOldQueue`，实际服务验证同下标、不同文件时清空旧表。另验证了接手时已有的随机切歌和回环音频流测试。 |
| `HANDOFF.md`、`PLAYBACK_AUDIT.md` | 更新当前基线、已执行验证和剩余验收。 |

仅本机构建缓存位于 `code/apps/desktop/src-tauri/target/`，未纳入 Git。`recovery-check/windows-qa.ps1` 为复跑入口，`qa-win/` 是临时 MSVC 和 SDK，`win-qa-build/` 是独立 Cargo 输出。`recovery-check/download_build_tools.py`、`extract_build_tools.py` 及 `win-cache/` 是本地构建辅助文件。未做系统安装或永久环境变量变更。清理 target 会同时丢失这套本机环境。

### 历史交接（以下「本轮」及旧基线均指此前的工作）

### 此前续接

基线仍为 `7d2a4ec`。以下改动和此前工作都在本地，未提交、未推送。没有修改版本号、锁文件、发行安装包或发布清单。同步更新了根目录 `PLAYBACK_AUDIT.md` 和 `HANDOFF.md`。

| 路径 | 关键改动 |
| --- | --- |
| `code/apps/desktop/src-tauri/src/db.rs` | `mac_roots`、`readable_roots`、`scan`、`prune_missing`。Mac 快扫使用 Tauri 系统音乐目录，扩展扫描加用户选过的目录，自定义仅扫所选目录。目录和文件去重，清理仅限在线根目录内确认不存在的记录。补扫描范围和离线卷测试。 |
| `code/packages/core/src/index.ts`、`code/apps/desktop/src/lib/PlayerProvider.tsx`、`code/apps/desktop/src/pages/LibraryPage.tsx`、`code/apps/desktop/src/pages/HomePage.tsx` | `ScanResult.inaccessible`、`savedScanDirs`、`scan` 和 `rescan`。启动增量扫描、手动重扫复用保存的选择，Mac 文案反映实际范围，提示无法读取的目录。 |
| `code/apps/desktop/src-tauri/src/mac_update.rs`、同目录 `lib.rs` | `links`、`download`、`save_image`、`mount`、`check_update`、`update_dmg_install`。区分网页与官方 HTTPS 镜像，检查跳转、状态、大小、UDIF 尾部和 hdiutil 返回码。失败时清除临时文件。 |
| `code/apps/desktop/src/lib/update.ts`、`code/apps/desktop/src/components/UpdateDialog.tsx`、`code/apps/desktop/src/pages/SettingsPage.tsx` | `downloadAndInstall`、`UpdateDialog`、`doCheckUpdate`。自动检查和设置页共享 Mac 下载弹窗。无直链走网页，镜像失败也能转网页，挂载成功后提示在访达手动替换。 |
| `code/apps/desktop/src-tauri/Info.macos.plist`、同目录 `tauri.conf.json` 和 `src/lib.rs`、`code/apps/desktop/src/App.tsx`、`code/apps/desktop/src/lib/bridge.ts`、同目录 `deeplink.ts` | 包内静态声明 shuyin 协议。改进 `stage_opened_file`、`on_run_event`、`onMacOpenFile`、`onDeeplink` 和 `parseDeeplink`，前台也接收文件事件，监听就绪后补取，限制普通文件读取大小，收紧分享路径并减少日志内容，排除 iPadOS 误判。 |
| `code/apps/android/android/app/build.gradle`、`code/apps/android/android/app/src/androidTest/java/cn/shuyin/player/PlaybackServiceTest.kt` | 用 Android 系统 InstrumentationTestRunner 驱动实际 PlaybackService 和 ExoPlayer，覆盖暂停换曲、恢复、连续三次接歌、迟到补表和定时停止。使用临时静音 WAV。 |
| `code/apps/desktop/src-tauri/src/player.rs`、`.github/workflows/windows-build.yml`、`.github/workflows/macos-build.yml` | 恢复被注释吞掉的 `prefetch_url_expires` 测试标记，增加锁文件测试、双架构和文件关联检查。修改 plist 后重签。默认 ad hoc，手动从 main 选择 notarize 时才使用 Developer ID 签名，分别公证应用和镜像并校验挂载副本。 |

根目录原先没有 HANDOFF.md，根据本项目前两次会话及工作区差异恢复进度。基线为 `7d2a4ec`。新增 `PLAYBACK_AUDIT.md` 和本文件。以下文件均相对 `code/apps/desktop/src/`，包含接手时已有的 6 个文件的改动。

| 路径 | 涉及符号与改动 |
| --- | --- |
| `pages/HomePage.tsx` | HomePage、histMeta、favMeta、推荐来源面板。精简空态、排序与找回说明，兼容免登录推荐，用实际歌曲数显示本批数量。 |
| `pages/HistoryPage.tsx`、`pages/LibraryPage.tsx` | HistoryPage、LibraryPage 的空态，去掉重复说明和移动端不可用的文件夹提示。 |
| `pages/SearchPage.tsx`、`pages/PlaylistSquarePage.tsx` | SearchPage、PlaylistSquarePage 的标题、搜索框、热搜与错误提示。切换单曲或歌单时同步输入框提示和无障碍名称。 |
| `pages/SettingsPage.tsx` | SettingsPage 与自定义主题区域，精简外观、均衡器、定时、更新、下载及缓存提示。 |
| `components/ImmersivePlayer.tsx`、`components/Shell.tsx` | 播放空态、歌词页入口及平板空态。 |
| `components/SourcesSection.tsx` | SourcesSection 的状态说明、导入按钮和帮助，去掉重复空态，保留故障与删除提示。 |
| `styles/handoff.css`、`styles/home.css`、`styles/mobile.css`、`styles/search.css` | 删除旧副标题和空态选择器，手机隐藏搜索页冗余标题，调整 .src-dir-actions 间距与按钮宽度。 |

后续操作体验优化仍在同一工作区，没有提交。修改路径继续相对 `code/apps/desktop/src/`。

| 路径 | 追加改动 |
| --- | --- |
| `App.tsx` | App 的 onKey、onDown、backRef 与 canBackRef。避免模态框上的按键及点击穿透队列，改善曲库快捷键切页。 |
| `components/Shell.tsx`、`styles/shell.css` | QueueDrawer 的 clearQueue、locateCurrent。清空前确认，显示当前序号，手动回到正在播放的歌曲。队列行忽略内部按钮产生的键盘事件。 |
| `pages/LibraryPage.tsx`、`styles/pages.css` | LibraryPage 的 clearSearch、filtered、onRowClick。支持匹配数、清空并聚焦、无结果恢复、隐藏勾选清理以及 Shift 范围选择。 |
| `pages/SearchPage.tsx`、`styles/search.css`、`styles/mobile.css`、`styles/handoff.css` | SearchPage 的 saveHistory、clearHistory、clearSearch 和请求清理。支持横滑浏览、管理单条记录、确认后清空，避免输入法选词时误提交及旧请求回填。 |

### 本轮播放修复

以下路径相对 `code/apps/`，均与原有界面改动共存，未提交。

| 文件 | 关键改动 |
| --- | --- |
| `desktop/src-tauri/src/smtc.rs` | `observe_interruptions` 处理开始 1、结束 0，按系统恢复建议、其他音频占用和有效恢复请求决定是否接回。锁屏暂停取消恢复。`observe_route_changes` 在媒体服务重置后标记失效输出。`artwork` 在 macOS 使用支持 NSImage 的尺寸与回调接口，缺类、缺选择器、图片损坏时跳过封面。 |
| `desktop/src-tauri/src/player.rs`、新增 `desktop/src-tauri/src/player/progress.rs` | `RecoveryTicket`、`recover_interruption`、`Cmd::RebuildStream` 和曲终重试核对播放请求。每个 `PrefetchSource` 单独记录有效音频样本。`OutputWatch` 连续 8 秒无输出和有效样本变化时限次重建，补静音不计入断点。`set_prefetch` 校验已交付前缀。`PlayerSnapshot.end_reason` 保留定时停止原因。新增进度、欠载、延迟取消、预取消费与定时停止测试。 |
| `desktop/src-tauri/src/lib.rs` | `next_prefetch` 接受上一次发送的数量，中断轮询与通知共用恢复检查。 |
| `android/android/app/src/main/java/cn/shuyin/player/PlaybackService.kt`、同目录 `Bridge.kt`、新增 `PlaybackRecovery.kt` | `HeadsetReconnect` 关联断开广播和输出移除，核对设备、曲目与加载批次。`NetworkWait`、`resumeAfterNet` 统一网络回调、探测、回前台和焦点恢复，焦点被拒保留等待。补表核对队头，定时停止和普通曲终分开，暂停时取消待执行的接歌。 |
| `android/android/app/build.gradle`、新增 `android/android/app/src/test/java/cn/shuyin/player/PlaybackRecoveryTest.kt` | 加入 JUnit 4 测试依赖和设备、网络、曲终测试。 |
| `desktop/src/lib/PlayerProvider.tsx`、`desktop/src/lib/bridge.ts`、新增 `desktop/src/lib/playbackPolicy.ts`、`desktop/tests/playbackPolicy.test.mjs` | `publishPrefetch` 按顺序递交连续可用曲目，换队列或换曲时丢弃迟到结果。`canAdvance` 同时保护曲终事件和轮询补播，`earlyEnd` 覆盖长曲开头的异常结束。 |

### 此前续接追加：曲终失败后的自动切歌修复

- `code/apps/desktop/src/lib/PlayerProvider.tsx`：移除会在连续 6 首取链失败后永久熔断的自动跳歌护栏。非网络取链失败继续走 `skipToPlayable`，失败记录只交给网络看门狗处理明确的网络故障，避免同一坏歌被重复重试后卡住。
- `code/apps/desktop/src/lib/playbackPolicy.ts`、`code/apps/desktop/tests/playbackPolicy.test.mjs`：新增 `canAutoSkipLoadFailure` 及回归用例，预取单首失败时继续交付后续可播曲目，适配 Android/iOS 息屏接歌。
- 日志核对结论：`幻听` 前连续失败达到 6 首后，旧代码在 `skipToPlayable` 直接返回。其后的 `retry 1/2`、`retry 2/2` 又重复加载 `幻听`，没有真正的下一首。这是本次用户反馈的直接原因。
- 本次验证：在 `code/apps/desktop` 执行 `node --experimental-strip-types --test tests/*.test.mjs`，7 项全部通过；`.\node_modules\.bin\tsc.cmd -p . --noEmit` 和从 `code` 根执行的 `tsc -p apps/desktop --noEmit` 均通过；`vite build` 成功，218 个模块，保留既有大产物警告；`git diff --check` 通过。
- Android 原生回归本次未重复成功运行：Gradle wrapper 试图联网下载时被沙箱拒绝，改用本地 Gradle 分发又遇到 Gradle daemon/native-platform 启动失败。没有把这次结果当作 Android 构建通过。

## 3. 已运行验证与真实结果

### 2026-12-28 当前结果

- 在 `code/apps/desktop/src-tauri` 执行 `pwsh -NoProfile -File .\target\recovery-check\windows-qa.ps1` 已通过。Rust 1.101.0、MSVC x64 14.44、SDK 10.0.26100.0，使用项目 `tests.manifest` 和离线锁文件依赖。先执行 `cargo test --locked --lib player::`（48 通过）和 `cargo check --locked --lib`（成功）。单独执行 `cargo test --locked --lib db::tests`（9 通过）、`cargo test --locked --lib mac_update::tests`（3 通过）。复跑时用 `cargo test --locked --lib -- db::tests mac_update::tests coverart::tests resume::tests history::tests ios_media::tests` 合并执行 32 项，计入前述 9 和 3 项。两组共 80 个不同用例通过，并非全库 122 项。多过滤词需放在 `--` 后，否则 Cargo 报 unexpected argument。覆盖 SQLite、断点、封面、历史和部分 Apple 共享逻辑，未实际运行 Apple 框架、系统挂载或物理音频。
- 起初报 `linker link.exe not found`，随后缺 `msvcrt.lib`、`winapifamily.h`，已分别补齐 CRT Store 导入库和 OneCore 共享头文件。微软渠道标注的目录摘要及长度与下载文件不同，使用本机 VS 安装器自带的 SignatureManager 在 Windows PowerShell 5.1 下独立验证目录，结果 Success 且证书链为 Microsoft Corporation 至 Microsoft Root Certificate Authority 2011。组件均按签名目录的 SHA-256 核对，VSIX 长度标注有出入但摘要一致。无需重新下载。普通终端若没加载临时环境仍会缺链接器。
- 在 `code/apps/desktop` 执行 `node --experimental-strip-types --test tests/*.test.mjs`，11 通过。`.\node_modules\.bin\tsc.cmd -p . --noEmit` 成功。Vite 桌面与 Android Web 资源构建均成功，各 218 个模块，保留大于 500 kB 的产物警告。根目录 `git diff --check` 通过。
- 使用 JDK 21、Gradle 8.10.2，在 `code/apps/android/android` 执行 `gradle --offline --no-daemon --max-workers=3 :app:testPhoneDebugUnitTest :app:testCarDebugUnitTest :app:assemblePhoneDebug :app:assembleCarDebug :app:assemblePhoneDebugAndroidTest :app:assembleCarDebugAndroidTest`，构建成功，XML 手机与车机各 4 项通过。沙箱内连接 Gradle daemon 和 ADB 失败，获准后用本机进程完成。
- Android 35 x86_64 只读静音模拟器，按调试包分别安装应用与测试 APK，执行 `adb -s <测试模拟器> shell am instrument -w -e class cn.shuyin.player.PlaybackServiceTest <调试包名>.test/android.test.InstrumentationTestRunner`。手机 `cn.shuyin.player.debug` 66.556 秒，车机 `cn.shuyin.player.car.debug` 64.708 秒，均为 `OK (4 tests)`。覆盖暂停换曲、跨曲与迟到补表、定时停止等待 30 秒、随机切歌后本地文件和回环流切换、相同下标不同来源。已确认退出模拟器。没有连接真机，未覆盖 WebView、实际声音、蓝牙和真实网络。

### 以往验证（下文的旧阻塞及通过数量已由本节最新结果更新）

### 最近一次续接验证

- 在 `code/apps/desktop/src-tauri` 使用已安装的 Rust 1.99.1，`cargo test --locked --lib player:: -j 3`、`cargo check --locked --lib -j 3` 均在构建依赖时失败，报错为 `error: linker \`link.exe\` not found`。vswhere 无 C++ 工具实例。改用 rust-lld 试链接也缺少 `kernel32.lib` 等 Windows SDK 库。微软工具目录返回内容与标注摘要不一致，未采用，未安装系统工具。使用现存 rlib 的 `rustc --test --emit=metadata` 通过，不能视为锁文件验收。
- 在原有忽略目录 `src-tauri/target/recovery-check` 内，将本轮目录选择、可读性检查、镜像内容识别源码加入此前的 Rust 隔离用例。使用 `rustc --target wasm32-wasip1 --test` 和 Wasmtime 36，20 项全部通过。Windows Node WASI 的目录读取报 `Function not implemented`，改为 Wasmtime 后相同测试成功。未覆盖 SQLite 全流程、原生 TLS 跳转、系统挂载、Apple 框架或物理声卡。Mac 的完整 Rust 测试已放进工作流，尚未运行。
- 在 `code/apps/desktop` 执行 `.\\node_modules\\.bin\\tsc.cmd -p . --noEmit`、`node --experimental-strip-types --test tests/*.test.mjs`、`.\\node_modules\\.bin\\vite.cmd build`。类型检查成功，4 项测试通过，217 模块构建成功，仍有大于 500 kB 的产物警告。用 TypeScript 转译当前前端并模拟桥接，6 个链接解析样例及弹窗网页分流、直链挂载、下载失败不计成功均通过。根目录 `git diff --check` 通过。
- 使用 JDK 21、Gradle 8.10.2，重建 Android Web 资源后在 `code/apps/android/android` 运行 `gradle --offline :app:testPhoneDebugUnitTest :app:testCarDebugUnitTest :app:assemblePhoneDebug :app:assembleCarDebug :app:assemblePhoneDebugAndroidTest :app:assembleCarDebugAndroidTest` 最终成功，手机与车机各 4 项单元测试通过。首次缺 AndroidX 测试依赖，经 Gradle 补齐后可离线构建。ADB 未发现真机。创建独立 Android 35 x86_64 无声模拟器，分别安装对应的 debug 和 androidTest 包。用 `adb -s <模拟器> shell am instrument -w -e class cn.shuyin.player.PlaybackServiceTest <调试包名>.test/android.test.InstrumentationTestRunner`，调试包名为 `cn.shuyin.player.debug` 与 `cn.shuyin.player.car.debug`。两次均返回 `OK (2 tests)`，约 53 秒。只用默认发现首次仅返回 `INSTRUMENTATION_CODE: 0`，以指定类的明确结果为准。测试结束已关闭该专用模拟器。未验证 WebView、物理声音、蓝牙或真实弱网。
- 用 PyYAML 和 `bash -n` 校验 macOS、Windows 两个工作流及其 Bash 脚本。将 plist 处理代码应用到临时样本两次，确认协议、歌单扩展名和 UTI 均保留且无重复。只读检查已有 DMG 的 UDIF 尾部和大小符合新规则。未执行远程工作流、真实挂载、签名、公证或发布。

### 本轮验证

- 在 `code/apps/android/android/` 使用本机 Gradle 8.10.2 与 JDK 21 执行 `gradle --offline :app:compilePhoneDebugKotlin :app:compileCarDebugKotlin :app:testPhoneDebugUnitTest :app:testCarDebugUnitTest`。两个版本编译成功，XML 报告手机、车机各 4 项通过，无跳过。用例包含移除与广播乱序、手动取消、焦点拒绝后重试、旧播放器失效和曲终边界。ADB 未列出已连接设备。
- 在 `code/` 执行 `.\apps\desktop\node_modules\.bin\tsc.cmd -p apps/desktop --noEmit`，通过。在 `code/apps/desktop/` 执行 `node --experimental-strip-types --test tests/playbackPolicy.test.mjs`，4 项通过。`.\node_modules\.bin\vite.cmd build` 通过，217 个模块，仍有混用动态与静态导入、部分产物超过 500 kB 的警告。根目录 `git diff --check` 通过。
- 将当前 `PlayerProvider.tsx` 的预取和曲终处理分支用 TypeScript 转译后隔离运行，模拟 Android、iOS 和桌面。第 6 首挂起时两移动端均已送出前 5 首，切换下标后迟到结果未发送，桌面未预取。7 个曲终分支符合预期，包括主动暂停、定时停止、正常交接、2 秒和中段断流、最后 10 秒结束。
- 在 `code/apps/desktop/src-tauri/` 执行 `cargo test --locked --lib player::tests --no-run` 及 `cargo check --locked --offline --lib` 均受本机 MSVC 工具链缺失阻塞，报错为 ``error: linker `link.exe` not found``。使用 Rust 1.99.1 和本地已有 rlib 执行 `rustc --test --emit=metadata` 通过。缓存的 winreg 为 0.56，项目声明 0.13，不能替代锁文件全量构建。
- 使用官方 WASI 标准库并校验工具链清单摘要，在忽略的构建目录内按源码提取播放逻辑，用 Node WASI 执行 18 项 Rust 隔离测试，全部通过。测试替换了系统音频、日志及部分非测试字段，未运行真实设备输出。另用 `aarch64-apple-ios`、objc2 0.6.5、block2 0.6.2 对 iOS 通知代码和 macOS 封面分支做隔离类型检查，均通过。没有链接 Apple 框架或运行 macOS、iOS 应用。

### 上轮验证

- 操作优化后再次通过下述类型检查、生产构建和差异检查。以本机临时 Vite 页面和内存测试设置验证 360 像素手机与桌面。前往桌面测试页时第一次等待导航超时，重新读取页面后正常完成。模拟 5 条记录，删除 1 条、取消清空后仍有 4 条，再确认清空。320 首模拟队列从末尾定位回首行，取消清空后仍有 320 首，确认后为空。桌面曲库用 320 首模拟数据验证筛选得 23 首和 0 首、隐藏勾选移除、Esc 和按钮清空后焦点保留。临时页面已移除。尚未用真机输入法、系统返回手势及原生存储验证。

- 在 `code/` 执行 `.\apps\desktop\node_modules\.bin\tsc.cmd -p apps/desktop --noEmit`，最终退出 0。中途发现可选字段错误 `TS18048: 'mix.songCount' is possibly 'undefined'`，已改用实际歌曲数组长度。
- 在 `code/apps/desktop/` 执行 `.\node_modules\.bin\vite.cmd build`，216 个模块构建通过。仍有动态与静态导入混用、部分产物超过 500 kB 的警告。根目录 `git diff --check` 通过。
- 用 `pnpm -F shuyin-desktop dev --host 127.0.0.1` 启动预览。通过浏览器检查桌面搜索、设置和均衡器，手机与车机搜索、广场和音源操作。手机 360 与 390 像素下导入按钮原先换行，修改后复测均同排且无截断。临时预览页已移除。
- 通过 Node 和当前 TypeScript 源码片段做隔离模拟，覆盖输出停滞、预取等待、曲终、Mac 更新输入。用 Python 只读解析本地 DMG，并核对脱敏后的历史事件数量。证据和局限见 `PLAYBACK_AUDIT.md`。没有执行四端真机测试、原生编译或发布。

## 4. 未完成事项与下一步第一条指令

**下一步第一条指令**　在有 Xcode 和 Apple SDK 的 Mac 上进入 `code/apps/desktop/src-tauri`，执行 `cargo test --locked --lib player::`。本次 Windows 端已完成，无需重新排查链接器。本机没有 Xcode 或已连接的 Android 真机，不能将 Windows 上的共享逻辑测试算作 Apple 验收。

1. 在 Mac 继续执行 `cargo test --locked --lib db::tests`、`cargo test --locked --lib mac_update::tests` 及 `cargo check --locked --lib`，本地构建 macOS、iOS。测试系统通知、锁屏媒体键、有效和损坏或空封面。实测外接盘拒绝访问、离线保留和重启增量扫描，冷启动和前台分享、歌单导入，更新网页、损坏镜像和成功挂载。
2. 按 `PLAYBACK_AUDIT.md` 第 6 节进行四端真机 30 分钟本地和在线长播、切输出、来电和断网回归。补测随机顺序下降及回绕、切歌中旧曲结束、同下标不同来源、中断结束 350 ms 内暂停或切歌、Android 乱序通知和网络先于焦点恢复，定时停止后 30 秒不出声。
3. 仅在明确发布授权和受保护签名配置均具备后，进行 Developer ID 签名、公证和干净机器首启检查。没有发布授权时不触发远程工作流。

## 5. 关键约束与已排雷结论

不要直接触发远端构建作验证。`.github/workflows/github-release.yml` 监听这几项构建完成，可能自动发布。未获发布指令时不推送、不改版本或发行文件。签名配置仅引用 CI secrets 名称，不在交接或日志中填入实际值。默认测试包的 ad hoc 签名不能替代 Developer ID 和公证。更新清单可选字段为 `macos_url`、`macos_url_alt`，兼容官方仓库的通用 `url` 镜像直链，镜像上限 512 MiB，当前通用网页继续走浏览器。

保留交接时已有的 16 个界面文件改动以及未跟踪文件。不要复制凭据、原始日志、脚本、播放链接和用户数据。工程依赖在桌面应用目录。不要把历史日志、缓存依赖类型检查、WASI 隔离测试或架构检查视为真机验收。

系统明确不建议恢复时，iOS 不自动播放。Android 仅在移除与断开广播相距不超过 2 秒时配对，优先使用设备类型和地址，系统不提供地址时按类型和产品名匹配，不能唯一识别同型号设备。有效音频按解码器交付的样本计算，不能检测驱动仍消费样本却没有物理声音的故障。
