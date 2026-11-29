# 疏音 ShuYin · 代码目录

> 疏影横斜，澄澈之音。

当前的功能清单、下载方式、目录结构与构建说明统一放在根目录 [README.md](../README.md)，这里只留一份快速导航。

**官网**：<https://shuyin.pages.dev/> · **GitHub**：<https://github.com/Kaikal/shuyin> · **Gitee（发布仓）**：<https://gitee.com/ghpgitee/shuyin-update>

## 目录

```
code/
  packages/
    core/            # 纯 TS：曲目模型、扫描结果、播放队列状态机
    lx-provider/     # 各平台接口适配（搜索 / 歌单 / 取链 / 登录）
    theme-engine/    # ThemeTokens / 内置主题 / 校验 / 导入导出
  apps/
    desktop/         # Tauri 2 + React 19 + Vite（桌面 / iPhone / macOS，安卓共用同一套前端）
    android/         # Kotlin 壳：WebView + media3 + 悬浮窗 / 锁屏页 / 灵动岛
    mobile/          # 早期 React Native 壳（已停用，仅留档）
    site/            # 官网静态页 + 发版脚本
```

## 快速开始

```bash
cd code
pnpm install
pnpm dev:desktop        # 只跑前端（浏览器预览）
pnpm tauri dev          # 带 Rust 后端的完整窗口
```

构建（Windows / Android / iOS / macOS）与发版流程见根目录 [README.md](../README.md#构建)。
