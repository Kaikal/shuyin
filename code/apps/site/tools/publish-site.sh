#!/usr/bin/env bash
# 把官网页面推到独立仓库（Cloudflare Pages 从 git 拉，只管页面、不管安装包）。
#
#   https://github.com/Kaikal/shuyin-website.git
#
# 仓库根目录就是页面根：index.html + downloads.json + assets/。CF Pages 那边
# 不要构建命令，输出目录填 `/`。安装包不在这里——它们挂在
# ghpgitee/shuyin-update 的 Releases 上（见 tools/publish-gitee.py）。
#
# 用法：bash code/apps/site/tools/publish-site.sh [提交说明]
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
SITE=$(cd "$HERE/.." && pwd)
ROOT=$(cd "$SITE/../../.." && pwd)
WORK="${SITE_WORK:-$ROOT/tmp/site-repo}"
REPO="https://github.com/Kaikal/shuyin-website.git"
MSG="${1:-site: 同步官网页面}"

# 这台机器的 schannel 报「吊销状态无法验证」，主仓也是靠这两项绕过的
GIT="git -c http.sslbackend=openssl -c http.sslverify=false"

echo "· 构建 dist/site/"
node "$SITE/build-site.mjs" >/dev/null

if [ ! -d "$WORK/.git" ]; then
  echo "· 首次：克隆 $REPO"
  rm -rf "$WORK"
  $GIT clone "$REPO" "$WORK"
else
  $GIT -C "$WORK" fetch -q origin
  $GIT -C "$WORK" reset -q --hard origin/main
fi

# 页面三件套整体覆盖，其它文件（LICENSE 等）保留。
# Windows 的 Git Bash 没有 rsync，这里按固定清单拷贝——页面本来就只有这几个文件。
cp -f "$ROOT/dist/site/index.html" "$WORK/index.html"
cp -f "$ROOT/dist/site/downloads.json" "$WORK/downloads.json"
mkdir -p "$WORK/assets"
cp -f "$ROOT/dist/site/assets/"* "$WORK/assets/"
: > "$WORK/.nojekyll"

cd "$WORK"
$GIT add -A
if $GIT diff --cached --quiet; then
  echo "· 页面没有变化，跳过提交"
else
  $GIT commit -q -m "$MSG"
  $GIT push origin HEAD 2>&1 | tail -2
  echo "· 推到 GitHub 完成（Cloudflare Pages 从这里拉）"
fi
