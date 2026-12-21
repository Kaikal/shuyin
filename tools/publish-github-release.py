#!/usr/bin/env python
"""把四端 GitHub Actions 产物自动发布到 GitHub Releases。

以前各端 workflow 只 upload-artifact，GitHub Releases 从 1.0.1 之后一直是手动传的，
所以官网/README 都到 1.0.7 了，GitHub Releases 还停在 1.0.1。
这个脚本由 `.github/workflows/github-release.yml` 在构建 workflow 完成后调用：
  · 按同一个 head_sha 找四个 workflow 的结果；
  · 还有平台在跑就退出（最后一个完成的会再触发一次并收齐）；
  · 下载成功平台的 artifact，按官网相同的文件名规整后上传 GitHub Release。

用法： python3 tools/publish-github-release.py <sha>
"""
from __future__ import annotations

import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile

REPO = "Kaikal/shuyin"
WANT = {
    "iOS build": "ios",
    "macOS build": "macos",
    "Windows build": "windows",
    "Android build": "android",
}


def token() -> str:
    tok = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
    if tok.strip():
        return tok.strip()
    p = subprocess.run(
        ["git", "credential", "fill"],
        input="protocol=https\nhost=github.com\n\n",
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    for line in p.stdout.splitlines():
        if line.startswith("password="):
            return line.split("=", 1)[1].strip()
    raise SystemExit("没有 GitHub token（GH_TOKEN / git credential）")


def api(path: str, tok: str, accept: str = "application/vnd.github+json"):
    req = urllib.request.Request(
        "https://api.github.com" + path,
        headers={
            "Authorization": "Bearer " + tok,
            "Accept": accept,
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.load(r)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def artifact_zip(art_id: int, tok: str) -> bytes:
    url = f"/repos/{REPO}/actions/artifacts/{art_id}/zip"
    req = urllib.request.Request(
        "https://api.github.com" + url,
        headers={"Authorization": "Bearer " + tok},
    )
    opener = urllib.request.build_opener(_NoRedirect)
    loc = None
    try:
        loc = opener.open(req, timeout=60).headers.get("Location")
    except urllib.error.HTTPError as e:
        if e.code in (301, 302, 303, 307, 308):
            loc = e.headers.get("Location")
        else:
            raise
    if not loc:
        raise RuntimeError(f"artifact {art_id} 没有下载地址")
    with urllib.request.urlopen(loc, timeout=300) as r:
        return r.read()


def pick_files(key: str, root: str):
    """从解压出来的 artifact 目录里按后缀挑出该端产物。"""
    found = []
    for dirpath, _dirs, files in os.walk(root):
        for f in files:
            p = os.path.join(dirpath, f)
            low = f.lower()
            if key == "android" and low.endswith(".apk"):
                found.append(p)
            elif key == "ios" and low.endswith(".ipa"):
                found.append(p)
            elif key == "windows" and low.endswith(".exe"):
                found.append(p)
            elif key == "macos" and low.endswith(".dmg"):
                found.append(p)
    return found


def main() -> None:
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        raise SystemExit("用法：publish-github-release.py <sha>")
    sha = sys.argv[1].strip()
    tok = token()

    # checkout 到的版本号（workflow 里按 TARGET_SHA checkout）
    conf_path = os.path.join("code", "apps", "desktop", "src-tauri", "tauri.conf.json")
    with open(conf_path, encoding="utf-8") as f:
        version = json.load(f)["version"]
    tag = f"v{version}"

    runs = api(f"/repos/{REPO}/actions/runs?head_sha={sha}&per_page=100", tok)["workflow_runs"]
    mine = {}
    for r in runs:
        if r.get("head_sha") != sha:
            continue
        key = WANT.get(r.get("name", ""))
        if not key:
            continue
        prev = mine.get(key)
        if prev is None or r.get("id", 0) > prev.get("id", 0):
            mine[key] = r

    active = [k for k, r in mine.items() if r.get("status") != "completed"]
    if active:
        print(f"还有平台在构建：{', '.join(active)}；等最后一个完成再发布 {tag}")
        return

    succeeded = {k: r for k, r in mine.items() if r.get("conclusion") == "success"}
    if not succeeded:
        print(f"{sha[:7]} 没有成功的构建，跳过发布 GitHub Release")
        return

    work = tempfile.mkdtemp(prefix="gh-release-")
    assets: list[str] = []
    try:
        for key, r in sorted(succeeded.items()):
            got = False
            arts = api(f"/repos/{REPO}/actions/runs/{r['id']}/artifacts", tok)["artifacts"]
            for a in arts:
                if a.get("expired"):
                    continue
                dest = os.path.join(work, key, str(a["id"]))
                os.makedirs(dest, exist_ok=True)
                blob = artifact_zip(a["id"], tok)
                with zipfile.ZipFile(io.BytesIO(blob)) as z:
                    z.extractall(dest)
                files = pick_files(key, dest)
                if key == "android":
                    phone = [p for p in files if "phone" in os.path.basename(p).lower()]
                    car = [p for p in files if "car" in os.path.basename(p).lower()]
                    for src, final in (
                        (phone[0] if phone else None, f"shuyin-android-{version}.apk"),
                        (car[0] if car else None, f"shuyin-car-{version}.apk"),
                    ):
                        if src:
                            out = os.path.join(work, final)
                            shutil.copyfile(src, out)
                            assets.append(out)
                            got = True
                elif files:
                    final = {
                        "ios": f"shuyin-ios-{version}.ipa",
                        "windows": f"shuyin-windows-{version}.exe",
                        "macos": f"shuyin-macos-{version}.dmg",
                    }[key]
                    out = os.path.join(work, final)
                    shutil.copyfile(files[0], out)
                    assets.append(out)
                    got = True
                if got:
                    break
            if not got:
                print(f"! {key} 的 artifact 里没找到安装包")

        if not assets:
            raise SystemExit("没有可发布的安装包")

        env = dict(os.environ, GH_TOKEN=tok)
        check = subprocess.run(["gh", "release", "view", tag, "--repo", REPO], env=env,
                               capture_output=True, text=True)
        if check.returncode != 0:
            notes = (
                f"疏音 {tag} 各端安装包（由 GitHub Actions 自动发布）。\n\n"
                "- Windows：NSIS 安装包\n"
                "- macOS：未签名 dmg（首次打开需右键 → 打开）\n"
                "- Android：手机版 / 车机版 APK\n"
                "- iOS：未签名 IPA（需自行重签安装）\n"
            )
            last = ""
            for i in range(5):
                p = subprocess.run(
                    ["gh", "release", "create", tag, "--repo", REPO,
                     "--title", f"疏音 {tag} 安装包", "--notes", notes],
                    env=env, capture_output=True, text=True,
                )
                if p.returncode == 0:
                    break
                last = (p.stderr or p.stdout).strip()
                # 另一个平台的 workflow 同时建了同一个 release：已经存在就继续 upload
                if "already exists" in last.lower():
                    break
                time.sleep(5)
            else:
                raise SystemExit(f"创建 GitHub Release 失败：{last}")

        for i in range(5):
            p = subprocess.run(
                ["gh", "release", "upload", tag, "--repo", REPO, "--clobber", *assets],
                env=env, capture_output=True, text=True,
            )
            if p.returncode == 0:
                break
            last = (p.stderr or p.stdout).strip()
            time.sleep(5)
        else:
            raise SystemExit(f"上传 GitHub Release 附件失败：{last}")

        print(f"GitHub Release {tag} 已更新：")
        for a in assets:
            print(f"  {os.path.basename(a)}  {os.path.getsize(a)} bytes")
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
