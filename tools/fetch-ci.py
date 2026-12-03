#!/usr/bin/env python
"""从 GitHub Actions 拉最新一次成功构建的四端产物到 dist-ci/。

用法：
  python tmp/fetch-ci.py            # 拉所有平台的「最新成功 run」
  python tmp/fetch-ci.py ios        # 只拉某一个（ios/macos/windows/android）

token 走 `git credential fill`（和 push 用的是同一份），不需要另配。
产物落 dist-ci/，已加进 .gitignore。
"""
import json
import os
import subprocess
import sys
import urllib.request
import zipfile

REPO = "Kaikal/shuyin"
WANT = {
    "ios": "iOS build",
    "macos": "macOS build",
    "windows": "Windows build",
    "android": "Android build",
}
OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "dist-ci")


def token():
    p = subprocess.run(
        ["git", "credential", "fill"],
        input="protocol=https\nhost=github.com\n\n",
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    for line in p.stdout.splitlines():
        if line.startswith("password="):
            return line.split("=", 1)[1].strip()
    raise SystemExit("拿不到 GitHub token（git credential fill 没返回 password）")


def api(path, tok, accept="application/vnd.github+json"):
    req = urllib.request.Request(
        "https://api.github.com" + path,
        headers={"Authorization": "Bearer " + tok, "Accept": accept,
                 "X-GitHub-Api-Version": "2022-11-28"},
    )
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.load(r)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def artifact_zip(art_id, tok):
    """artifact 下载是 302 到 Azure Blob 的签名 URL。

    坑：跟着 302 一起把 Authorization 带过去，Azure 会回
    401「Server failed to authenticate」——第二跳必须裸着去。
    """
    url = "/repos/%s/actions/artifacts/%d/zip" % (REPO, art_id)
    req = urllib.request.Request("https://api.github.com" + url,
                                 headers={"Authorization": "Bearer " + tok})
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
        raise SystemExit("artifact %d 没拿到下载地址" % art_id)
    with urllib.request.urlopen(loc, timeout=300) as r:
        return r.read()


def main():
    only = sys.argv[1] if len(sys.argv) > 1 else None
    tok = token()
    runs = api("/repos/%s/actions/runs?branch=main&per_page=30" % REPO, tok)["workflow_runs"]
    picked = {}
    for r in runs:
        name = r.get("name")
        if name in WANT.values() and r.get("status") == "completed" and r.get("conclusion") == "success":
            picked.setdefault(name, r)          # runs 已按时间倒序，第一条就是最新
    os.makedirs(OUT, exist_ok=True)
    got = []
    for key, wf in WANT.items():
        if only and key != only:
            continue
        r = picked.get(wf)
        if not r:
            print("!! %-8s 没有成功的 run" % key)
            continue
        arts = api("/repos/%s/actions/runs/%d/artifacts" % (REPO, r["id"]), tok)["artifacts"]
        for a in arts:
            if a.get("expired"):
                continue
            blob = artifact_zip(a["id"], tok)
            dest = os.path.join(OUT, key)
            os.makedirs(dest, exist_ok=True)
            with zipfile.ZipFile(__import__("io").BytesIO(blob)) as z:
                z.extractall(dest)
            for dirpath, _d, files in os.walk(dest):
                for f in files:
                    p = os.path.join(dirpath, f)
                    print("   %-10s %-42s %8.2f MB" % (key, f, os.path.getsize(p) / 1048576.0))
                    got.append(p)
        print("%-8s <- run #%s (%s, %s)" % (key, r["run_number"], r["id"], r["head_sha"][:7]))
    print("\n产物目录: %s" % OUT)
    for p in got:
        print(p)


if __name__ == "__main__":
    main()
