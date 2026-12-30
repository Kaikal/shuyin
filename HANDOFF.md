# 疏音项目交接

**新会话从这里开始**　基线 `3cfb99b`（1.0.8 batch9）。用户从 iPhone 锁屏曲终停播追加到 Android 和 Windows 播放中途停住。本轮已修改、编译并回归共享引擎与 Android 两版。保留下方 iPhone 修复、灵动岛和多端启动内存改动，尚未提交、推送、发版或替换发行安装包。

## 最新交接 · Android 和 Windows 播放中断排查

### 1. 当前总目标与验收标准

检查 Android、Windows 及共用引擎的其他平台在播放中途、曲终及重新加载时停住的原因。能从已有断点继续、在独立的输出停滞后再次恢复、按序接歌且不重复切歌，尊重主动暂停、定时停止、断网等待和系统音频焦点。

### 2. 已完成改动清单

以下四个文件是用户追加问题后的修改。上一节 iPhone 的七个代码和测试文件仍保留在工作区，另更新了根目录 `HANDOFF.md`。

- `code/apps/android/android/app/src/main/java/cn/shuyin/player/PlaybackRecovery.kt` 新增 `PrepareProgress.changed/reset`，比较本次和上次的缓冲量及播放位置。固定非零断点不会无限推迟超时检测，切换位置和网络恢复后重新采样。
- 同目录 `PlaybackService.kt` 的 `armPrepWatch` 使用上述状态，保留原有网络检测、失效批次拦截和失败后接歌路径。
- `code/apps/android/android/app/src/test/java/cn/shuyin/player/PlaybackRecoveryTest.kt` 新增 `preparationRequiresNewProgressAfterResume`，验证断点不变、缓冲增长、向后拖动和恢复网络。
- `code/apps/desktop/src-tauri/src/player/progress.rs` 修改 `OutputWatch.stalled/suspend`，重建后输出和有效音频均向前推进至少 5 秒才能再尝试重建。新增 `a_second_independent_stall_can_recover_after_real_playback`，覆盖静音填充、同曲二次停滞和持续故障限次。

### 3. 已运行验证与真实结果

- 在 `code/apps/android/android` 使用本机 JDK 21 和 Gradle 8.10.2，TEST_ASSETS 指向 `code/apps/desktop/src-tauri/target/continuation-web-check` 的绝对路径。执行 `gradle --offline --no-daemon --max-workers=3 -I ../../desktop/src-tauri/target/memory-android/assets.gradle :app:testPhoneDebugUnitTest :app:testCarDebugUnitTest :app:assemblePhoneDebug :app:assembleCarDebug`，结果 `BUILD SUCCESSFUL in 29s`，手机、车机 PlaybackRecoveryTest 的 XML 均为 5 项、0 失败、0 错误。
- 在 `code/apps/desktop/src-tauri` 用下方 iPhone 小节所述 Windows QA 环境、前端目录及相同 Cargo 测试命令，结果 111 通过、0 失败、7 默认忽略、24 未选中。保留 5 条既有未使用代码警告。`git diff --check` 通过。前端 67 项、两项隔离播放验收结果见下方，在追加修改前运行。当前 Windows 机器没有 Xcode。此轮没有重跑 Android 模拟器、没有真实设备长播，未证明历史停播只有这两个原因。

### 4. 未完成事项与下一步第一条指令

1. 首先运行 `git status --short`，完整保留现有改动，再检查 `PlaybackService.kt` 的 `onCompletion`、`setPrefetch` 和 `takePrefetch`，结合 `PlayerProvider.tsx` 的 `buildPrefetch`、`silentEnd` 与 `bridge.onPlayerEvent`，复现 Android 锁屏后 6 条预取全部消费、WebView 挂起、延迟补表或错过唯一 ended 通知时的行为。检查自然曲终是否只被消费一次，不能在手动暂停、定时停止、失去焦点、切歌或换队列后自行起播。
2. 使用独立只读 Android 35 模拟器重新运行手机和车机的 `PlaybackServiceTest`，增加耗尽预取和断点卡住的回归。Windows 用单独的测试程序验证同曲两次输出设备中断，另测最小化、睡眠恢复、长播和断网。不要操作用户的真实播放队列。
3. 在有 Xcode 和 Apple SDK 的 Mac 上继续下方 iPhone 锁屏长播验收，同时检查 macOS 的音频路由切换。不运行可能自动发布的远程流程。

### 5. 关键约束与已排雷结论

桌面端主要靠前端接曲终，iOS 可原生取链，Android 播放服务只有有限预取。Android 的预取耗尽分支会释放焦点、设 endReason 为 natural 并发出一次 ended，若此时 WebView 挂起仍有停播风险，本轮没有将它当成已在用户设备复现的结论。安卓本次修的是准备阶段非零断点掩盖停滞，不能代替对已 READY 后持续缓冲的验证。Windows 同一故障不能无限次重建设备，补静音不算有效恢复。不记录曲名、播放地址、账号或脚本，不更改锁文件、版本、安装包及原有工具链。

---

## 历史交接 · iPhone 锁屏自动播放下一首

### 1. 当前总目标与验收标准

用户明确问题发生在 iPhone 锁屏后，一曲结束未自动播放下一首。锁屏后应独立按队列接歌，预取耗尽、地址过期、单首缺原料也要尝试可播放的后续曲目，解锁不重复切歌，主动暂停及定时停止保持静音。

### 2. 已完成改动清单

以下路径相对 `code/apps/desktop/`。

- `src/lib/PlayerProvider.tsx` 的 `pushChainNow`、`playList`、`playOne` 和锁屏回调先用现有数据发送队列，常规发送等待注册表和音质就绪。`observeNativePlayback` 根据同曲暂停确认和原生恢复状态解除前端暂停标记，曲终轮询也使用事件确认的出声记录。修正旧歌尾帧导致的加载超时误判，限制慢请求重复触发冻结恢复。
- `src/lib/online.ts` 的 `nativeChainItem` 在原料缺失时保留缓存 ID 与顺序，换源后匹配实际平台。`src/lib/playbackPolicy.ts` 新增 `shouldRecoverLoadTimeout`。对应测试在 `tests/online.test.mjs`、`tests/playbackPolicy.test.mjs`。
- `src-tauri/src/player.rs` 的 `ahead_plan`、`ahead_push`、`spawn_ahead` 预判队头直链到曲尾时的有效期，原位更新、校验迟到结果，空表补入时重置起点，恢复播放时重查。`ready_src` 维护手动消费后的起点。`relay_next_with_intent` 和 `relay_dir` 区分手动和自动接歌，缺原料时检查本地与缓存，按现有自动补试上限寻找后续可用项。新增四个 background 测试。
- `src-tauri/src/taskbar/playback_test.rs` 扩展隐藏主窗的跨入口恢复、漏发曲终及定时停止测试。根目录 `HANDOFF.md` 记录本轮进度。

### 3. 已运行验证与真实结果

- 改前实测空表补入后 `left: None / right: Some(0)`，缺原料时 `assertion failed: relay_next(sh, &p.tx)`，前端丢失缺原料曲目。隐藏主窗从托盘恢复后停在 `step=9 index=0 playing=false position=60.00`。这些用例修复后通过。
- 桌面目录 `.\node_modules\.bin\tsc.cmd -p . --noEmit` 通过，`node --experimental-strip-types --test --test-reporter=spec tests/*.test.mjs` 67 通过，`.\node_modules\.bin\vite.cmd build --base ./ --outDir ./src-tauri/target/continuation-web-check` 成功，仍有混合导入和大产物警告。
- 在 `src-tauri` 复用 `target/recovery-check/windows-qa.ps1` 的临时 MSVC 环境及清单，TAURI_CONFIG 的 build.frontendDist 为 `target/continuation-web-check`。`cargo test --locked --offline --lib --features tauri/custom-protocol -- taskbar:: desktop_island desktop_windows_test ios_media:: player:: db::tests net::tests altsearch:: coverart:: history:: mac_update:: resume:: src_url_tests:: --quiet` 共 110 通过、7 默认忽略、24 未选中。测试程序另用 `--ignored --exact <测试名> --nocapture` 分别跑 `player::tests::background_audio_continues_without_webview` 与 `taskbar::playback_test::taskbar_controls_hidden_player`，均通过。无 WebView 时真实静音 WAV 顺序 3 → 4 → 2 → 3。隐藏主窗实测恢复后自动接第 2 首，漏掉曲终通知可回绕，播完本首停止保持 7 秒。测试图标资源警告不影响断言。

### 4. 未完成事项与下一步第一条指令

1. 在有 Xcode 和 Apple SDK 的 Mac 上先执行 `git status --short`，保留全部既有改动，在 `code/apps/desktop/src-tauri` 运行 `cargo test --locked --lib player::` 并本地构建 iOS 调试版。
2. 用 iPhone 播放有权使用的音频，分别验证刚点播放立即锁屏、锁屏超过 10 分钟且超过 6 首、随机回绕、缓存与在线混合、手动暂停恢复、定时停止及解锁对齐。
3. 如仍有停播，核对脱敏后的队列下标、预取剩余量、原生接歌结果和系统中断事件。没有授权不发布。

### 5. 关键约束与已排雷结论

Windows 测试覆盖共享 Rust 引擎和前端，不能替代 iOS 系统挂起、音频会话和真实网络验收。历史日志中有四条预取地址一起过期的记录，不能据此断言本次设备的唯一原因。保持 10 分钟直链期限、断网等待和有限跳过策略。锁屏后不依赖 JS 定时器。不要输出歌曲、链接、脚本或凭据，不清理现有构建环境，不触发远程构建。

---

## 历史交接 · 桌面灵动岛关闭和启动内存

### 1. 当前总目标与验收标准

灵动岛在自动隐藏或置顶时点击 × 均可关闭，主窗隐藏时也要保存开关状态。减少桌面端和手机、车机的启动内存，同时保留队列恢复、窗口重开、页面切换和播放控制。

### 2. 已完成改动清单

以下路径相对 `code/apps/desktop/`。保留新文件 `src/MainWindow.tsx` 和 `src-tauri/src/desktop_windows_test.rs`。

- `src/styles/island.css` 的 `.di-levels` 不再接收指针，`.di-close` 位于装饰层上方，收起时禁止点击。
- `src-tauri/src/lib.rs` 的 `run` 删除四个隐藏窗口的预建。通过 `on_window_thread` 异步调度歌词、音乐桌面、音乐锁屏和灵动岛。歌词、桌面与锁屏关闭时经 `destroy_auxiliary` 释放。托盘图标仍在启动时注册，菜单首次打开由 `tray_fit` 测量、`present_tray_menu` 定位，之后复用菜单。
- `src/main.tsx`、`src/MainWindow.tsx`、`src/components/DesktopLyrics.tsx`、`src/components/TrayMenu.tsx`、`src/components/MusicDesk.tsx` 按窗口拆分入口与样式。音乐桌面在订阅完成后发送 ready。`src/lib/musicDesk.ts` 同步更新说明。
- `src/App.tsx` 的 `PageSlot` 按需挂载，触屏保留相邻页，已访问页面保留状态。音乐桌面开关失败时提示。`src/styles/pages.css` 更新说明。`src/components/Shell.tsx` 的 `QueueDrawer` 在退场后释放列表，未打开时保留数据和外壳。`src/components/Cover.tsx`、`src/pages/DownloadsPage.tsx` 延迟加载队列和下载封面。
- `src-tauri/src/desktop_windows_test.rs` 新增 `startup_and_auxiliary_windows` 隔离回归测试。根目录 `HANDOFF.md` 记录本轮进展。

### 3. 已运行验证与真实结果

- 桌面目录运行 `.\node_modules\.bin\tsc.cmd -p . --noEmit` 通过，`node --experimental-strip-types --test --test-reporter=spec tests/*.test.mjs` 65 项通过。`.\node_modules\.bin\vite.cmd build --base ./ --outDir ./src-tauri/target/memory-web-check` 成功，仍有大文件警告。`git diff --check` 通过。
- `src-tauri` 使用 `target/recovery-check/windows-qa.ps1` 的临时编译环境，TAURI_CONFIG 的 build.frontendDist 设为 `target/memory-web-check`。`cargo test --locked --offline --lib --features tauri/custom-protocol -- taskbar:: desktop_island desktop_windows_test ios_media:: player:: db::tests net::tests altsearch:: coverart:: history:: mac_update:: resume:: src_url_tests::` 通过 107 项，默认忽略 6 项，筛除 24 项。用同一测试程序 `--ignored --exact <名称> --nocapture` 分别跑 `desktop_windows_test::startup_and_auxiliary_windows`、`desktop_island_native_window`、`desktop_island_cover_opens_hidden_main`、`desktop_island_native_seek`、`taskbar::playback_test::taskbar_controls_hidden_player` 均通过。移除测试 RUSTFLAGS 后 `cargo build --locked --offline --bin shuyin-desktop --features tauri/custom-protocol` 通过，有 9 条既有警告，确认 `target/win-qa-build/debug/shuyin-desktop.exe` 嵌入所查 13 个资源。
- Windows 隔离 WebView2 测试使用相同主窗尺寸和条件模拟原启动流程及优化后流程，统计测试进程树在第 8 秒的 WorkingSetPrivate 总和。空队列 288.4 → 121.1 MiB，500 条无封面虚拟曲目 449.9 → 122.5 MiB，窗口 5 → 1，进程 11 → 7。500 条的 DOM 元素 10673 → 319，隐藏队列行 500 → 0。实测覆盖展开动画结束后的中心命中和合成点击、主窗隐藏时开关写回、两次队列开合、各辅助窗开关重用。音乐桌面测试用置顶模式，未挂载系统壁纸层。
- Android 用 JDK 21、Gradle 8.10.2 离线执行 `:app:assemblePhoneDebug :app:assembleCarDebug :app:testPhoneDebugUnitTest :app:testCarDebugUnitTest`，两种调试包均构建成功，单测各 4 项通过。通过临时 Gradle 初始化脚本分别打入新旧前端，临时测试与 APK 位于 `src-tauri/target/memory-android/`。只读离线 Android 35 模拟器用 InstrumentationTestRunner 注入 500 条模拟队列，冷启 9 秒后以 `dumpsys meminfo` 汇总应用与新增 WebView 渲染进程的 PSS，三次中位数手机 258.4 → 187.0 MiB，车机 225.0 → 197.2 MiB。手机和车机开关队列、切页与按需挂载通过，模拟器已关闭。

### 4. 未完成事项与下一步第一条指令

本次需求已完成本地验证。新会话先运行 `git status --short` 并保留已有文件。若继续做实机验收，优先在用户允许的 Windows 环境核对原有曲库下的启动内存和真实鼠标点击，再用 Mac 与 iOS 真机验证辅助窗和触屏横滑。没有发布指令时不要触发远程构建。

### 5. 关键约束与已排雷结论

改前命中栈为 `I → SPAN.di-levels → path → svg → BUTTON.di-close`，透明装饰仍拦截点击，直接调用按钮 click 会漏掉故障。WebView2 创建不能堵在同步 IPC 中。Android 初次采样报 `ps: bad NAME`，已改用 `ps -A` 匹配新增渲染进程。手机首次断言误以为固定从首页启动，实际恢复歌单广场，按真实活动页及左右邻页判断后通过。Windows 私有工作集与 Android PSS 只适合同平台前后比较，不能预估用户设备的绝对值。未做 Apple 原生编译和真机测试。请保留已有构建工具链和未跟踪文件，不记录用户曲目、播放地址或凭据。

---

## 历史交接 · 灵动岛封面与 Windows 任务栏播放控制

### 1. 当前总目标与验收标准

点击桌面灵动岛专辑缩略图可恢复隐藏或最小化的主窗口，Windows 任务栏右键菜单提供上一首、播放 / 暂停、下一首和显示 / 隐藏桌面歌词。应用已运行时操作不强制弹出主窗，冷启动播放能从已保存的位置开始。

### 2. 已完成改动清单

本节路径相对 `code/apps/desktop/`。上个会话在交接后开始的改动和本轮续接合并记录如下。

- `src/components/DesktopIsland.tsx` 的封面和标题按钮直接调用 `show_main`，保留事件回退。`src-tauri/src/lib.rs` 的 `desktop_island_cover_opens_hidden_main` 用相同 WebView2 参数建窗，验证实际封面中心命中及隐藏、最小化恢复。
- `src-tauri/Cargo.toml` 增加 Windows Shell、COM 相关特性。新增 `src-tauri/src/taskbar.rs`，用 `setup`、`register` 和 `links` 建立四个 Windows 跳转列表任务，`dispatch` 校验参数并排队，`take_taskbar_play` 仅提前取走队首播放请求，`take_taskbar_actions` 取剩余操作。`src-tauri/src/winscheme.rs` 共享 `self_exe`，复用 Windows 路径前缀处理。
- `src-tauri/src/lib.rs` 的 `run` 接入首次启动和单实例转发，保留分享链接和正常唤起。`lyrics_open` 改为异步等待主线程建窗结果，`lyrics_hide`、`lyrics_close` 传回失败。
- `src/lib/desktopLyrics.ts` 的 `takeTaskbarPlay`、`onTaskbarAction` 仅在 Windows 桌面启用。`src/lib/PlayerProvider.tsx` 在恢复曲目时合并主动播放请求。`src/App.tsx` 的 `handlePlayerAction` 共用队列和播放控制，`changeLyrics` 按上一次窗口操作结果串行切换歌词。
- 新增 `tests/taskbar.test.mjs`、`src-tauri/src/taskbar/playback_test.rs`，覆盖冷启动、重复通知、非 Windows、连续开关、单实例子进程、隐藏主窗和静音播放。上述新文件未跟踪，应一并保留。

### 3. 已运行验证与真实结果

- 桌面目录执行 `node --experimental-strip-types --test --test-reporter=spec tests/*.test.mjs`，65 项通过。`.\node_modules\.bin\tsc.cmd -p . --noEmit` 及改为 `-p ../../packages/lx-provider` 均通过。`.\node_modules\.bin\vite.cmd build --base ./ --outDir ./src-tauri/target/taskbar-web-check` 成功，仍有混合导入和大产物警告。
- 在 `src-tauri` 沿用 `target/recovery-check/windows-qa.ps1` 的工具链、测试清单和目标目录，设 `TAURI_CONFIG` 的 `build.frontendDist` 为 `target/taskbar-web-check`。运行 `cargo test --locked --offline --lib --features tauri/custom-protocol -- taskbar:: desktop_island ios_media:: player:: db::tests net::tests altsearch:: coverart:: history:: mac_update:: resume:: src_url_tests::`，107 通过、5 项默认忽略、24 项未选中。
- 将上述测试程序分别以 `--ignored --exact <测试名> --nocapture` 运行，5 项全部通过。`taskbar::tests::taskbar_register_isolated_list` 成功注册并清理独立测试菜单。`taskbar::playback_test::taskbar_controls_hidden_player` 以独立标识加载真实主界面和两个静音 WAV，从 5 秒断点起播，歌词连切两次回到关闭，随后通过五次子进程启动验证暂停、下一首、上一首、开关歌词，结束时 `pending=0 restored=true lyrics=false`，主窗口始终隐藏。`desktop_island_cover_opens_hidden_main`、`desktop_island_native_window`、`desktop_island_native_seek` 通过，150% 缩放尺寸正确，静音拖至 60 秒并回拖至 30 秒后播到 30.48 秒。
- 去掉测试专用 RUSTFLAGS，执行 `cargo build --locked --offline --bin shuyin-desktop --features tauri/custom-protocol` 成功，有 9 条既有未使用代码警告。已核对 `src-tauri/target/win-qa-build/debug/shuyin-desktop.exe` 内嵌这次的脚本、样式、灵动岛页面及原生命令。本机未安装 rustfmt，未执行自动格式化。

### 4. 未完成事项与下一步第一条指令

两项功能本地回归已通过。先运行 `git status --short` 保留既有改动，再根据用户新要求继续。若要做最终实机验收，在有权操作的 Windows 测试环境检查已固定图标上的右键菜单排版及鼠标实点，分别检查应用关闭、最小化和托盘状态。不要自动覆盖安装包。

### 5. 关键约束与已排雷结论

冷启动首次加载期间直接调用切换播放会取消加载，曾实测 `playing=false position=5.00 pending=0`。桌面歌词窗口未预建时同步创建 WebView2 曾卡在第 4 步，改成异步建窗后通过。连点两次歌词开关原本会连续打开，现已串行处理。测试程序缺默认图标资源的警告不影响断言。封面测试通过 WebView2 的命中检测及 DOM 点击执行，菜单注册与转发测试未直接操作用户已固定的图标。只用合成静音数据，未检查真实歌曲听感。保留历史未提交文件及构建工具链，不推送、不触发远程构建或发布。

---

## 历史交接 · QQ 歌词时间与桌面灵动岛跳播

### 1. 当前总目标与验收标准

QQ 逐行歌词在长停顿前不持续慢染，逐字和逐行来源可辨、单曲时间可调，灵动岛松手只跳播一次且播放器实际到达目标，暂停、播放、曲尾回拖和切歌均正常。

### 2. 已完成改动清单

下列路径相对 `code/`，其中桌面文件相对 `code/apps/desktop/`。

- `packages/lx-provider/src/platforms/tx.ts` 的 `getLyric` 兼容字符串成功码、有效数字 ID 和独立明文 QRC。保留原有降级。 `packages/core/src/index.ts` 的 `LyricLine.estimatedDuration` 只代表估计演唱时长。
- 桌面 `src/lib/online.ts` 的 `estimateQqLines`、`readOnlineLyric` 用相邻中文句的字速限制 QQ 普通行的长空档。 `alignedLyrics` 复核跨平台重复行及偏差中位数，含离线匹配缓存。 `src/lib/smoothClock.ts` 的 `lyricProgress` 和 `src/components/FoliaLyrics.tsx` 共用估算，保留真实行首和字时间。
- 新增 `src/lib/lyricTiming.ts` 的 `lyricTimingKey`、`withLyricLead`。 `src/lib/useLyricDisplay.ts`、`src/lib/PlayerProvider.tsx`、`src/lib/settings.ts` 按实际曲目、提供方与时间轴特征保存显示提前量。 `src/components/ImmersivePlayer.tsx` 和 `src/styles/immersive.css` 增加「歌词时间」、右键和更多菜单入口，步长 100 毫秒，范围正负 5 秒，可复原。
- `src/components/DesktopIsland.tsx` 的 `seekTo` 按落点提交一次原生跳播。 `src/lib/islandWindow.ts` 的 `islandSeekTime`、`waitingForIslandSeek` 防旧快照回写。 `src/styles/island.css` 关闭滑轨上默认触摸手势。 `src/App.tsx`、`src/lib/musicDesk.ts` 传递队列下标并校验未装载曲目的操作归属。
- `src-tauri/src/lib.rs` 的 `seek` 校验可选下标，`desktop_island_native_seek` 通过独立 WebView2 和真实播放器验证静音 WAV，`src-tauri/src/db.rs` 暴露测试专用 WAV 生成器。 `src-tauri/src/player.rs` 的 `PrefetchSource` 用带轮次的空块标记解码末尾，等待缓冲消费期间仍接收回拖，补整块及末尾不足一块的测试。
- `tests/islandWindow.test.mjs`、`tests/lyricTiming.test.mjs`、`tests/online.test.mjs` 增加落点、旧帧、时间微调、估算、取词和错配用例。保留上轮新增但尚未跟踪的文件。

### 3. 已运行验证与真实结果

- 桌面目录 `node --experimental-strip-types --test --test-reporter=spec tests/*.test.mjs` 62 项通过。 `.\node_modules\.bin\tsc.cmd -p . --noEmit` 和同命令改为 `-p ../../packages/lx-provider` 均通过。 `.\node_modules\.bin\vite.cmd build --base ./ --outDir ./src-tauri/target/island-seek-web-check` 成功，保留混合导入、大文件警告。内存设置及模拟 React 验证连续提前、换歌、换平台、升级、重新挂载和恢复原始时间。 `git diff --check` 通过。
- 曲尾回拖测试修复前出现 `called Result::unwrap() on an Err value: Disconnected`，修复后通过。沿用下方 Windows QA 工具链，设置 TAURI_CONFIG 的 build.frontendDist 为 `target/island-seek-web-check`。在 `src-tauri` 执行 `cargo test --locked --offline --lib --features tauri/custom-protocol -- desktop_island ios_media:: player:: db::tests net::tests`，84 通过、2 个图形测试默认忽略。移除测试专用 RUSTFLAGS 后 `cargo build --locked --offline --bin shuyin-desktop --features tauri/custom-protocol` 成功，9 条既有未使用代码警告，确认 `target/win-qa-build/debug/shuyin-desktop.exe` 内嵌本次脚本和样式文件名。
- 单独执行上述测试程序 `--ignored --exact desktop_island_native_seek --nocapture`，本地文件和本机 HTTP Range 模拟流均通过。120 秒静音 WAV，5 秒暂停拖到 60 秒，再恢复播放回拖至 30 秒，分别继续到 30.48 和 30.49 秒。两次操作分别只收到一条跳播。回环模式由临时本机服务提供相同静音 WAV，测试环境变量 `SHUYIN_TEST_RANGE_PORT` 指向其端口，服务已关闭。图标资源警告未影响测试。指针使用合成事件，替代了指针捕获，没有操作用户主窗。

### 4. 未完成事项与下一步第一条指令

先执行 `git status --short` 保护现有工作区。若继续听感验收，用本次 Windows 调试版和有权使用的音频重听用户指出的句子，区分行首晚和句内染色慢，再检查真实鼠标在主窗最小化时回拖的结果。可按用户新需求继续，勿重复已完成的改动。

### 5. 关键约束与已排雷结论

用户反馈的「QQ音乐 · 按行估算」表示当前句是 QQ 自己的逐行词，未取得该句真实字时间。仅核对了脱敏缓存统计，未能按曲目精确定位用户所举样例。其他歌曲的时间差不能用作固定提前量。未验证 QQ 线上原始响应、原曲听感或移动端真机。禁止记录原始歌词、播放地址和凭据，不解密受保护数据。保留旧缓存和所有已有未提交改动，不替换发行包、不触发发布。

---

## 历史交接 · 桌面灵动岛自动隐藏、置顶与收藏

### 1. 当前总目标与验收标准

开启桌面灵动岛后默认在主屏工作区顶边露出 88×8 的小条，悬停平滑展开至 344×136，移开后释放下方点击区域。点图钉常驻 344×44 单行歌词，点爱心切换「我喜欢的音乐」中的收藏。以上为逻辑像素。桌面灵动岛总开关保持原偏好。

### 2. 已完成改动清单

基线为 `27c76f3`（1.0.8 batch8）。本轮修改 10 个已有工程文件，新增 2 个尚未跟踪的文件，另更新根目录 `HANDOFF.md`。尚未提交或发布。以下路径相对 `code/apps/desktop/`。

- `src/components/DesktopIsland.tsx`、`src/components/icons.tsx`、`src/styles/island.css` 新增顶边小条、图钉和爱心，处理悬停、键盘、拖动和减弱动效。控件命中位置固定，收起时隐藏的控件不可操作。
- `src/lib/islandWindow.ts` 的 `watchIslandBounds` 在展开时先放大原生窗口，收起时等待动画结束，折返会取消旧请求。`tests/islandWindow.test.mjs` 覆盖切换时序和连续 DPI 变化。以上两个文件为新增文件，须一并保留。
- `src-tauri/src/lib.rs` 的 `IslandMode`、`island_bounds`、`place_island`、`desktop_island_resize`、`set_desktop_island` 实现三种窗口尺寸，Windows 用 SetWindowPos 一次调整位置和大小。新增原生几何和独立 WebView2 测试。
- `src/App.tsx`、`src/lib/musicDesk.ts` 传递当前曲目收藏、图钉和减弱动效状态。主窗口核对曲目 ID 后复用 `toggleFav(favRecOf(t))`。`src/lib/settings.ts`、`src/lib/uiPrefs.ts`、`src/lib/backup.ts`、`src/pages/SettingsPage.tsx` 让图钉和「设置 → 界面 → 桌面灵动岛 → 鼠标移开时自动隐藏」共用可备份的偏好。

### 3. 已运行验证与真实结果

- 在桌面应用目录运行 `node --experimental-strip-types --test --test-reporter=spec tests/*.test.mjs` 55 项通过，`.\node_modules\.bin\tsc.cmd -p . --noEmit` 通过。Vite 以 `build --base ./ --outDir ./src-tauri/target/island-auto-hide-web-check` 构建成功，保留混合导入和大于 500 kB 的警告。
- 使用下文的 Windows 本机工具链及测试清单，`cargo test --locked --offline --lib -- desktop_island ios_media:: player:: db::tests` 对应 76 项通过。单独使用 `--features tauri/custom-protocol` 编译并执行 `--ignored --exact desktop_island_native_window --nocapture`，1 项通过。150% 缩放下实测 132×12、516×204、516×66、516×204、132×12，窗口内外尺寸一致且保持置顶。测试程序提示图标资源未找到，不影响断言。
- 将 TAURI_CONFIG 的 build.frontendDist 设为 `target/island-auto-hide-web-check` 并去掉测试专用 RUSTFLAGS 后，`cargo build --locked --offline --bin shuyin-desktop --features tauri/custom-protocol` 成功，保留 9 条未使用代码警告。已核对 `src-tauri/target/win-qa-build/debug/shuyin-desktop.exe` 内含本次脚本、样式、页面和命令。
- 浏览器使用合成数据和模拟窗口桥验证动画中间帧、折返、减弱动效、拖动单次跳播、切歌、空曲目、图钉及爱心。早期快速点击曾误跳播，固定命中区域后连续六次复测通过。临时页面与服务已清理。用内存存储及模拟 React 环境另验主窗口动作、在线收藏元数据、切歌旧请求拦截、重新加载偏好及主窗取消收藏。

### 4. 未完成事项与下一步第一条指令

**下一步第一条指令**　先在仓库根目录运行 `git status --short`，核对并保留上述未提交改动及两个新文件，再按用户的新功能需求定位代码、修改并验证。若用户尚未说明要改哪个功能，先询问具体需求。

如新需求涉及灵动岛，可在完整桌面程序中播放自有音频，实际悬停、点图钉及爱心，移开后点小条下方的其他应用，再重启核对常驻偏好与「我喜欢的音乐」。本次 Windows 原生测试只验了位置、尺寸和置顶。未实测跨应用点击、完整播放器重启或 macOS。此前四平台逐字歌词仍缺授权实测样例。

### 5. 关键约束与已排雷结论

本轮只涉及桌面灵动岛，未更改手机端、逐字取词或发行安装包。后续如改动灵动岛，原生与前端的三种尺寸须同步调整。不要只改透明度而保留大窗口。保留现有构建缓存、未跟踪文件和安装包，未获授权不推送或触发发布。

---

## 历史交接 · 四平台逐字歌词与版本匹配（本地开发和回归已完成）

### 1. 当前总目标与验收标准

四平台按实际播放版本选择逐字歌词，停顿、拖音、快句和回跳时播放页、桌面歌词与灵动岛同步，缺失逐字数据时保留可用原词和正确精度，离线、手动选词和换源互不覆盖。当前基线为 `10ae509`，下方历史交接中的灵动岛、简繁显示等未提交改动均已保留。未提交、推送、发布或替换发行安装包。

### 2. 已完成改动清单

- `code/packages/lx-provider/src/wordLyrics.ts` 新增 `lyricText`、`qrcText`、`wordLrc`，统一可读文本、UTF-8 Base64、QRC XML、相对和绝对毫秒。该目录 `http.ts` 的 `lyricStamp` 和 `lrcTime` 保留毫秒精度。
- `code/packages/lx-provider/src/platforms/kg.ts`、`tx.ts`、`kw.ts`、`wy.ts` 的 `getLyric` 接入明文 KRC、QRC、酷我结构化行内增强 LRC、网易云 YRC 和旧 K。无法取得有效逐字时沿用普通歌词。酷我只读取现有行数据中的明确字标，尚未确认独立公开逐字接口。
- `code/packages/core/src/index.ts` 增加 `LyricsDoc.provider`。`code/apps/desktop/src/lib/smoothClock.ts` 的 `lyricTimingLabel` 标明实际歌词提供方和当前行精度。
- `code/apps/desktop/src/lib/online.ts` 的 `ResolvedPlay.lyricSong`、`lyricSourceId`、`lyricTarget`、`onlineLyric`、`lyricElsewhere`、`alignedLyrics` 按实际音频版本选词。本平台逐字优先，逐行先显示，再限时搜索同版本逐字。最多两个并行搜索，取词按来源 ID 合并。`titleMatch.ts` 的 `sameLyricVersion` 核对完整歌名、歌手集合、已知时长和专辑版本。时长差最多 2 秒，短曲更严。`lyrics.ts` 对在线曲目自动 LRCLIB 兜底同样核对，保留手动查询。
- 同目录新增 `playbackLyrics.ts` 的 `lyricsFor` 统一前台、重试及预告，旧逐行缓存先显示，自动复查间隔 30 分钟。`mediaCache.ts` 的 `rememberLyric` 串行写入，`cachedMatchedLyric` 和 `rememberMatchedLyric` 单独存实际版本、来源 ID 和逐字文本，7 天失效，保留原生精确 LRC。`audioCache.ts` 的 `warmCache`、`cachedLyricSong` 为新换源音频缓存保留必要曲目信息。
- 同目录 `PlayerProvider.tsx` 的 `showSource`、`adoptSource`、`pushLyricsForPlan`、歌词加载与 `reloadLyrics` 跟随换源、预览、手动选择和过期请求。`code/apps/desktop/src/components/Shell.tsx` 的 `usePeekLyric` 使用同一预告入口。
- `code/apps/desktop/tests/online.test.mjs` 新增模拟响应、错版、优先级、超时、离线、切歌和换源音频冷启动测试。保留上一轮未跟踪文件，新增两个 TS 文件也未跟踪，不要清理。

### 3. 已运行验证与真实结果

- 在 `code/apps/desktop` 执行 `node --experimental-strip-types --test --test-reporter=spec tests/*.test.mjs`，最终 51 通过、0 失败。最初三家新增的 5 项在旧实现上均失败，接入后通过。连续切歌测试最初假设只会请求一家，报 `2 !== 1`，同步返回的两家均可取词。改为逐一核对请求 ID 均属于最后一首，确认并发峰值为 2。
- 在同一目录执行 `.\node_modules\.bin\tsc.cmd -p . --noEmit` 及 `.\node_modules\.bin\tsc.cmd -p ../../packages/lx-provider --noEmit` 均通过。`.\node_modules\.bin\vite.cmd build --base ./ --outDir ./src-tauri/target/lyric-source-web-check` 成功，仍提示 `Some chunks are larger than 500 kB after minification.`
- 使用下方历史记录中 `src-tauri/target/recovery-check/windows-qa.ps1` 的 MSVC、SDK 和测试清单环境，在 `code/apps/desktop/src-tauri` 执行 `cargo test --locked --offline --lib -- desktop_island ios_media:: player:: db::tests`，75 通过、0 失败、51 被筛除。移除测试 RUSTFLAGS，TAURI_CONFIG 的 build.frontendDist 设为 `target/lyric-source-web-check`，执行 `cargo build --locked --offline --bin shuyin-desktop --features tauri/custom-protocol` 成功，有 9 条编译警告。确认 `target/win-qa-build/debug/shuyin-desktop.exe` 内含本次主脚本、island.html 和灵动岛命令。
- 浏览器用合成酷我逐行和 QQ 逐字响应渲染实际播放页歌词组件、桌面歌词及灵动岛。隔离开发预览内置演示时钟后，三处 2 秒逐行为 25%，升级后同一时刻停顿为 50%，3.5 秒拖音约 63%，5.2 秒快句 50%，回跳 1 秒 0%。已移除临时页面、停止开发服务。未验证原生置顶、真实音频听感、手机真机或平台实时逐字响应。

### 4. 未完成事项与下一步第一条指令

**第一条指令**　先运行 `git status --short`，检查是否已提供有权使用的四家逐字响应或自有音频样例，基于这些样例验证接口实际字段、精度和听感。不要重复实现已通过的解析、版本选择和缓存逻辑。

1. 优先对照酷我是否提供可读取的字时刻、酷狗和 QQ 是否返回可读文本。没有授权样例时保留降级，不能把合成测试计为线上覆盖。
2. 原生环境验证换源后重启离线播放、手动搜索中切歌、独立窗口置顶及移动端锁屏。旧音频索引没有换源 ID，无法追溯未记录的来源。

### 5. 关键约束与已排雷结论

不解密受保护的歌词载荷，不接入来历不明的中转服务，不记录凭据、原始平台响应或播放链接。只用合成测试数据。严格匹配对缺少歌手、时长或版本信息的候选会放弃跨平台替换。普通歌词不能保证对字。保持本地同名 LRC、内嵌、手动搜索、简繁偏好、旧缓存、既有未提交改动和发行文件。不要触发远端工作流或发布。

---

## 历史交接 · 四平台逐字歌词（开发前）

### 1. 当前总目标与验收标准

在已实现网易云逐字歌词和桌面灵动岛的基础上，为酷狗、QQ 音乐、酷我补齐可获取的逐字时间，按实际播放版本优先选择本平台逐字歌词、其他平台可靠匹配的逐字歌词、普通逐行歌词，确保停顿、拖音、快句和跳播时染色跟随时间轴，缺数据时正常降级并明确显示精度。

用户本轮要求先交接，下一会话再开发三家逐字取词和跨平台优选。以下为最新任务，后面的中文显示和播放修复属于历史记录。

### 2. 已完成改动清单

当前基线为 `10ae509`（1.0.8.batch7）。本轮代码仍在工作区，未提交、未发布。下列路径相对仓库根目录，分组中的文件名相对对应目录。

- `code/packages/core/src/index.ts` 新增 `LyricWord`、`LyricLine.words`、`parseTimedText`。`parseLrc` 支持增强 LRC 尖括号时间、全局 offset 和重复行标签。字时间为绝对秒，`endIndex` 为 UTF-16 文本结束位置。
- `code/packages/lx-provider/src/platforms/wy.ts` 的 `createWyApi.getLyric`、`wordLrc` 优先处理 YRC 和旧版 K 歌词，转换为增强 LRC，失败时保留普通 LRC 及旧接口。其余三家本轮未修改。
- `code/apps/desktop/src/lib/` 下的 `online.ts` 增加 `onlineLyric(track, exactOnly)`，`PlayerProvider.tsx` 的 `lyricSourceId`、`lyricsFor`、`triedWordLyrics` 按实际换源标识读取缓存，对正在播放的网易云旧逐行缓存先显示、再尝试升级。`lyricRequest` 防止后台请求覆盖手动选择。`lyrics.ts` 修复重新加载和纯文本来源，`lyricScript.ts` 在简繁转换后维护字边界。
- 同目录 `smoothClock.ts` 的 `lineSpan` 修复快句被强行延长的问题。`wordPosition`、`lyricProgress`、`useLyricPaint`、`lyricTimingLabel` 负责按字计算、测量实际字宽和显示精度。`desktopLyrics.ts`、`musicDesk.ts` 传递完整时间轴，`settings.ts` 增加 `KEYS.desktopIsland`。
- `code/apps/desktop/src/components/` 下的 `LyricsView.tsx`、`FoliaLyrics.tsx`、`DesktopLyrics.tsx`、`MusicDesk.tsx` 已接入逐字时间。播放页标明「逐字时间」「按行估算」或「无时间轴」。
- `code/apps/desktop/` 下的 `island.html`、`vite.config.ts`、`src/main.tsx`、`src/App.tsx`、`src/pages/SettingsPage.tsx`、`src/components/DesktopIsland.tsx`、`src/styles/island.css` 接入独立桌面灵动岛。入口在「设置 → 界面 → 桌面灵动岛」，默认关闭，记忆状态，悬停展开，支持播放、切歌、拖动进度、回主窗和关闭。
- `code/apps/desktop/src-tauri/` 下的 `src/lib.rs` 实现 `desktop_island_set`、`desktop_island_resize`、`island_bounds` 及窗口生命周期。`capabilities/default.json` 和生成的 `gen/schemas/capabilities.json` 增加 island 窗口。`src/ios_media.rs` 的 `parse_lrc` 清除缓存中的逐字标签，避免锁屏露出时间码。
- `code/apps/desktop/tests/lyricTiming.test.mjs`、`code/apps/desktop/tests/online.test.mjs` 增加逐字进度、增强 LRC、模拟网易云响应与降级测试。新增的测试文件、灵动岛组件、样式和 HTML 尚未跟踪，勿清理。

### 3. 已运行验证与真实结果

在 `code/apps/desktop` 执行过以下检查。

- `.\node_modules\.bin\tsc.cmd -p . --noEmit` 通过。`node --experimental-strip-types --test tests/*.test.mjs` 最终 34 项通过，0 失败。`git diff --check -- . ../../packages` 通过。
- `.\node_modules\.bin\vite.cmd build --base ./ --outDir ./src-tauri/target/island-web-check` 通过，包含 `island.html`。有 `Some chunks are larger than 500 kB after minification.` 警告。
- 在 `src-tauri` 使用本机已有 `target/recovery-check/windows-qa.ps1` 中的 MSVC、SDK 和测试清单环境，`cargo test --locked --offline --lib -- desktop_island ios_media:: player:: db::tests` 通过 75 项，0 失败，51 项被筛除。测试需要 `-C link-arg=/MANIFEST:EMBED -C link-arg=/MANIFESTINPUT:$PWD\tests.manifest`。
- 使用上述编译工具环境，去掉测试专用 RUSTFLAGS，设置 `TAURI_CONFIG` 的 `build.frontendDist` 为 `target/island-web-check`，运行 `cargo build --locked --offline --bin shuyin-desktop --features tauri/custom-protocol` 成功。Windows 调试版在 `code/apps/desktop/src-tauri/target/win-qa-build/debug/shuyin-desktop.exe`，确认内嵌前端资源、灵动岛页面及命令。未安装或发布。
- 浏览器模拟播放验证灵动岛 344×44 收起、344×136 展开、暂停切歌、拖动到 60 秒和归零。四字样例前两字后停顿时，裁切约 50%。测试页已清理，开发服务已停止。
- 尚未用真实音频听感验证，未实测四家线上逐字响应、原生置顶交互或移动端真机。接口测试用合成样例，不能据此认定每首歌都有逐字数据。

### 4. 未完成事项与下一步第一条指令

**第一条指令**　先运行 `git status --short`，读取上列关键改动和下列三家 `getLyric`、`onlineLyric`、`lyricElsewhere`、`lyricsFor`、`cachedLyric`、`rememberLyric`，从三家逐字数据的接口和测试样例开始实现，保留现有网易云及灵动岛改动。

1. 检查 `code/packages/lx-provider/src/types.ts` 的 `PlatformApi.getLyric` 和 `code/packages/lx-provider/src/platforms/` 内的 `kg.ts`、`tx.ts`、`kw.ts`。酷狗当前按 hash 搜索后请求 `fmt=lrc`，QQ 当前从 `fcg_query_lyric_new` 读取普通 LRC，酷我当前将 `songinfoandlrc` 的行时间拼成 LRC。核对各平台可用的逐字数据格式与权限，包括酷狗 KRC、QQ 音乐 QRC、酷我逐字数据。使用可合法获取的接口或用户提供的样例，先为每家补模拟响应、时间单位、相对与绝对时刻、异常和无逐字回退测试，再接入统一时间轴。缺少可用数据时继续提供普通歌词，明确记录未验证部分。
2. 改进 `code/apps/desktop/src/lib/online.ts` 和 `PlayerProvider.tsx`。现在 `onlineLyric` 拿到本平台任意非空文本就返回，`lyricElsewhere` 也返回首个非空结果。改为本平台有逐字就直接使用，只有逐行时先显示并保留，后台从其余三家选同版本逐字结果。核验歌名、歌手、时长及现场、翻唱、DJ、加速等版本差异。无可靠逐字结果时保留本平台逐行，其次沿用其他逐行及纯文本兜底。避免切歌后旧请求回写、并发搜索失控或阻塞播放。
3. 在 `code/apps/desktop/src/lib/mediaCache.ts` 和 `lyricsFor` 中处理四平台旧缓存升级、来源及版本身份、可靠匹配缓存和失效。补跨平台优先级、错版拒绝、超时、离线缓存、手动搜索优先、切歌竞态测试。重跑第 3 节检查，验证播放页、桌面歌词和灵动岛同步。有授权样例时再做音频对照。

### 5. 关键约束与已排雷结论

- 四家已有普通歌词获取。当前只有网易云新增专门的逐字获取路径，本地增强 LRC 也支持逐字。普通 LRC 缺少字级信息，不能承诺精确对字。
- `effectiveSong` 和 `substitutedTo` 表示实际换源情况。切勿把其他平台模糊匹配的结果直接当成 `exact: true` 永久覆盖原歌词。现有 `scoreMatch`、`MATCH_MIN` 和时长容差仅是候选筛选依据。缓存升级须保留离线可用的原词，并区分实际播放版本与歌词来源。
- 保留本地同名 LRC、内嵌歌词、手动搜索和简繁显示偏好。复用现有渲染和缓存格式，避免重复开发。不要清空旧缓存或覆盖已有安装包、未提交改动和无关文件。测试和交接只用合成数据，不写凭据、密钥或个人信息。

---

## 历史交接 · 中文歌词显示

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
