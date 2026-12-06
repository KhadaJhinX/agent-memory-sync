#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""sync-wb-docs —— 把 Windows 端 WorkBuddy→mnemon 的档案（workbuddy-*.md）镜像到云端 mnemon 档案库

背景：本地 .workbuddy/memory 由 WorkBuddy 自己写，本地 mnemon-bridge（21:00 任务）把它归档成本地
mnemon 文档（C:\\Users\\<you>\\.mnemon\\documents\\active\\workbuddy-*.md）。云端此前只在
2026-11-13 07:04 收到过一份快照，之后不再更新 → 云端 doc-search 看不到最新 WorkBuddy 记忆。
本脚本单向（本地→云端）按 size 差异补齐，并顺带把 index.json 里对应条目的 size/contentHash 校准。

约定（已实测确认）：index 的 contentHash = sha256(frontmatter 之后的正文 .strip())。
"""
import datetime
import glob
import hashlib
import json
import os
import subprocess
import sys

# ── 环境配置：按你的部署改这里，或用环境变量覆盖 ───────────────────────
CLOUD_ROOT = os.environ.get("SYNC_CLOUD_ROOT", "/workspace/KhadaJhin")
WIN_USER   = os.environ.get("SYNC_WIN_USER", "<you>")


KEY = f"{CLOUD_ROOT}/keep/ssh/local_key"
OPTS = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no", "-o", "ConnectTimeout=10"]
SSH = ["ssh", "-i", KEY, "-p", "2222"] + OPTS
SCP = ["scp", "-P", "2222", "-i", KEY] + OPTS

WIN_ACTIVE = f'C:/Users/{WIN_USER}/.mnemon/documents/active'
CLOUD_DOCS = f"{CLOUD_ROOT}/home/.mnemon/documents"
CLOUD_ACTIVE = CLOUD_DOCS + "/active"
INDEX = CLOUD_DOCS + "/index.json"
LOG = f"{CLOUD_ROOT}/keep/logs/sync-wb-docs.log"
# 心跳：本脚本「无变化就完全静默」，日志 mtime 会被巡检误判成 stale，
# 所以每轮无论有没有活都写一个心跳文件，判活只看它（healthcheck 第 7 段）。
HB = f"{CLOUD_ROOT}/keep/.hb-sync-wb-docs"
STAGE = f"{CLOUD_ROOT}/data/wb-docs-stage"

PS_LIST = (
    "powershell -NoProfile -Command \""
    "Get-ChildItem -LiteralPath '" + WIN_ACTIVE + "' -Filter 'workbuddy-*.md' -File -ErrorAction SilentlyContinue | "
    "ForEach-Object { $_.Name + '|' + $_.Length }\""
)


def say(m):
    line = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S ") + m
    print(line, flush=True)
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(line + "\n")


def body_hash(path):
    b = open(path, "rb").read()
    s = b.decode("utf-8", errors="replace")
    if s.startswith("---"):
        parts = s.split("---", 2)
        body = parts[2] if len(parts) > 2 else s
    else:
        body = s
    return hashlib.sha256(body.strip().encode()).hexdigest()


def list_remote():
    r = subprocess.run(SSH + ["{WIN_USER}@127.0.0.1", PS_LIST], capture_output=True)
    if r.returncode != 0:
        return None
    out = {}
    for ln in r.stdout.decode("utf-8", "replace").replace("\r", "").splitlines():
        ln = ln.strip()
        if "|" not in ln:
            continue
        name, size = ln.rsplit("|", 1)
        if not size.isdigit():
            continue
        out[name.strip()] = int(size)
    return out


def main():
    remote = list_remote()
    if not remote:
        say("跳过：本地离线或列目录失败（2222 隧道？）")
        return 0
    os.makedirs(STAGE, exist_ok=True)
    changed, added = [], []
    for name, size in sorted(remote.items()):
        dst = os.path.join(CLOUD_ACTIVE, name)
        if os.path.exists(dst) and os.path.getsize(dst) == size:
            continue
        tmp = os.path.join(STAGE, name)
        r = subprocess.run(SCP + ["{WIN_USER}@127.0.0.1:" + WIN_ACTIVE.replace("\\", "/") + "/" + name, tmp],
                           capture_output=True)
        if r.returncode != 0 or not os.path.exists(tmp) or os.path.getsize(tmp) != size:
            say("拉取失败：%s" % name)
            continue
        existed = os.path.exists(dst)
        with open(tmp, "rb") as fsrc, open(dst, "wb") as fdst:
            fdst.write(fsrc.read())
        os.unlink(tmp)
        (changed if existed else added).append(name)

    if not changed and not added:
        # 静默：只在状态变化时记日志，避免 30 分钟一条噪声
        return 0

    ix = json.load(open(INDEX, encoding="utf-8"))
    by_name = {d.get("filename"): d for d in ix["documents"]}
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    for name in changed + added:
        dst = os.path.join(CLOUD_ACTIVE, name)
        e = by_name.get(name)
        if e is None:
            say("索引无条目（只补了文件，需插件重建索引）：%s" % name)
            continue
        e["sizeBytes"] = os.path.getsize(dst)
        e["contentHash"] = body_hash(dst)
        e["updatedAt"] = now
        e["revision"] = int(e.get("revision") or 0) + 1
    tmp_ix = INDEX + ".tmp"
    with open(tmp_ix, "w", encoding="utf-8") as f:
        json.dump(ix, f, ensure_ascii=False, indent=1)
    os.replace(tmp_ix, INDEX)
    say("同步完成：更新 %d、新增 %d（%s）" % (len(changed), len(added), ", ".join(changed + added)[:300]))
    return 0


if __name__ == "__main__":
    rc = 0
    try:
        rc = main()
    except Exception:
        import traceback
        try:
            say("异常：" + traceback.format_exc().replace("\n", " | ")[-600:])
        except Exception:
            pass
        rc = 1
    finally:
        try:
            with open(HB, "w", encoding="utf-8") as _f:
                _f.write(datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S") + "\n")
        except Exception:
            pass
    sys.exit(rc)
