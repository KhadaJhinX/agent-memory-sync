#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""dsh-memory-merge —— 让云端 DSH 与本地 DSH 的 mnemon 完全共用一套记忆。

每 10 分钟跑一次，全部幂等：
  1) 数据库：两端 insights / edges 取并集；同 id 按 updated_at 后写覆盖（删除因此也能传导）
  2) 运行时：两端 runtime 条目取并集（按内容哈希去重），把同一条目集写回两端
  3) 投影：各自用并集重建 MEMORY.md / USER.md

本地离线（2222 反向隧道不通）时整轮跳过，记一行日志。
"""
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import datetime

# ── 环境配置：按你的部署改这里，或用环境变量覆盖 ───────────────────────
CLOUD_ROOT = os.environ.get("SYNC_CLOUD_ROOT", "/workspace/KhadaJhin")
KEY      = os.environ.get("SYNC_SSH_KEY", f"{CLOUD_ROOT}/keep/ssh/local_key")
CLOUD_DB = f"{CLOUD_ROOT}/home/.mnemon/data/default/mnemon.db"
CLOUD_RT = f"{CLOUD_ROOT}/home/.mnemon/runtime"
WIN_USER = os.environ.get("SYNC_WIN_USER", "<you>")
WIN_TMP  = os.environ.get("SYNC_WIN_TMP", "/C:/Users/<you>/.mnemon/_sync")
WIN_PY   = os.environ.get("SYNC_WIN_PY",  r"python C://Users//<you>//.mnemon//_sync//%s")
LOG      = f"{CLOUD_ROOT}/keep/logs/dsh-memory-merge.log"

# 2026-11-19 加：runtime 条目数跌幅护栏。
# 事故背景：11-18 19:35 本地导出 runtime 从 48 条静默掉到 28 条（idleReview 精简，
# 无任何告警）。本脚本按"并集"写回，云端 memories.json 跟着从 45 条缩到 30 条，
# memory 类 31→16，丢掉 cpolar 串行 / 沙箱持久化 / 对外入口 / 反向隧道 等核心铁律，
# 再经 dsh-memory-sync 传导到本地 DSH 与 WorkBuddy，一整天无人发现。
# 现在：写盘前先比条目数，跌幅超阈值就拒绝覆盖、留存现场快照并写告警日志。
RUNTIME_SHRINK_RATIO = 0.85      # 允许的最大保留比例，低于它即判定为异常掉条
ALERT_LOG = f"{CLOUD_ROOT}/keep/logs/memory-coverage-alert.log"

MUTABLE = ("content", "category", "importance", "tags", "entities", "source",
           "deleted_at", "updated_at", "effective_importance")

OPTS = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no", "-o", "ConnectTimeout=10"]
SSH = ["ssh", "-i", KEY, "-p", "2222"] + OPTS
SCP = ["scp", "-P", "2222", "-i", KEY] + OPTS
WIN = f"{WIN_USER}@127.0.0.1"


def say(msg):
    line = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S ") + msg
    print(line, flush=True)
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(line + "\n")


OK_IMPORTANCE = ("critical", "normal", "low")


def norm_importance(v):
    """把上游写进来的 importance 归一到插件枚举。

    mnemon 的 parseRuntime 只接受 critical/normal/low 三个字符串，
    一条不合规就会让整份 memories.json 被判 invalid —— 记忆、技能管理、
    内置插件页会一起显示「未生效」。2026-11-16 就是因为一个 0.8 触发过。
    """
    if isinstance(v, str):
        s = v.strip().lower()
        if s in OK_IMPORTANCE:
            return s
        if s in ("high", "urgent", "must"):
            return "critical"
        if s in ("medium", "mid", "default"):
            return "normal"
        if s in ("low", "minor"):
            return "low"
        try:
            v = float(s)
        except ValueError:
            return "normal"
    if isinstance(v, bool):
        return "normal"
    if isinstance(v, (int, float)):
        return "critical" if v >= 0.75 else ("normal" if v >= 0.4 else "low")
    return "normal"


def win(cmd):
    r = subprocess.run(SSH + [WIN, cmd], capture_output=True, text=True,
                       errors="replace", timeout=120)
    return r.returncode, (r.stdout or "").strip(), (r.stderr or "").strip()


def win_up():
    rc, out, _ = win("echo ok")
    return rc == 0 and "ok" in out


def push(local, remote_name):
    r = subprocess.run(SCP + [local, "%s:%s/%s" % (WIN, WIN_TMP.strip("/"), remote_name)],
                       capture_output=True, text=True, timeout=240)
    if r.returncode != 0:
        say("推送 %s 失败：%s" % (remote_name, (r.stderr or "").strip()[:120]))
    return r.returncode == 0


def pull(remote_name, local):
    r = subprocess.run(SCP + ["%s:%s/%s" % (WIN, WIN_TMP.strip("/"), remote_name), local],
                       capture_output=True, text=True, timeout=300)
    if r.returncode != 0:
        say("拉取 %s 失败：%s" % (remote_name, (r.stderr or "").strip()[:120]))
    return r.returncode == 0


def norm_key(text):
    return hashlib.sha256("".join(text.split()).encode()).hexdigest()


def runtime_guard(union, cloud_entries):
    """runtime 跌幅护栏：条目数/字节异常缩水时拒绝写盘。

    返回 True 表示放行，False 表示拦截。
    只在"减少"方向生效；正常新增/替换不受影响。
    """
    def mb(entries):
        return sum(len((e.get("content") or "").encode("utf-8")) for e in entries)

    old_n, new_n = len(cloud_entries), len(union)
    old_b, new_b = mb(cloud_entries), mb(union)
    if old_n == 0:
        return True

    n_ratio = new_n / old_n
    b_ratio = (new_b / old_b) if old_b else 1.0
    if n_ratio >= RUNTIME_SHRINK_RATIO and b_ratio >= RUNTIME_SHRINK_RATIO:
        return True

    msg = ("拦截 runtime 写盘：条目 %d->%d (%.1f%%)，字节 %d->%d (%.1f%%)，"
           "阈值 %.0f%%" % (old_n, new_n, n_ratio * 100, old_b, new_b,
                            b_ratio * 100, RUNTIME_SHRINK_RATIO * 100))
    say(msg)
    try:
        with open(ALERT_LOG, "a", encoding="utf-8") as f:
            f.write(msg + "\n")
    except OSError:
        pass
    # 留现场：把"被拒绝的新版本"和"当前线上版本"各存一份，便于事后比对
    try:
        stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
        os.makedirs(os.path.join(CLOUD_RT, "guard"), exist_ok=True)
        json.dump({"version": 1, "entries": union},
                  open(os.path.join(CLOUD_RT, "guard", "rejected-%s.json" % stamp),
                       "w", encoding="utf-8"), ensure_ascii=False, indent=2)
        json.dump({"version": 1, "entries": cloud_entries},
                  open(os.path.join(CLOUD_RT, "guard", "kept-%s.json" % stamp),
                       "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    except Exception as e:
        say("护栏快照写入失败：%s" % e)
    return False


def main():
    if not win_up():
        say("跳过：本地离线（2222 隧道不通）")
        return 0

    rc, out, err = win(WIN_PY % "export_all.py")
    if rc != 0:
        say("本地导出失败：%s %s" % (out, err))
        return 1
    exp = tempfile.mktemp(suffix=".json")
    if not pull("export.json", exp):
        return 1
    d = json.load(open(exp, encoding="utf-8"))
    os.unlink(exp)
    say("本地导出 " + (out.splitlines()[-1] if out else ""))

    c = sqlite3.connect(CLOUD_DB)
    c.row_factory = sqlite3.Row
    cic = [r[1] for r in c.execute("PRAGMA table_info(insights)") if r[1] != "embedding"]
    cec = [r[1] for r in c.execute("PRAGMA table_info(edges)")]
    icols = [x for x in d["icols"] if x in cic]
    ecols = [x for x in d["ecols"] if x in cec]

    # 本地 -> 云端（id 缺失则插入，updated_at 更新则覆盖）
    cloud_upd = {}
    for r in c.execute("select id, updated_at from insights"):
        cloud_upd[r["id"]] = r["updated_at"] or ""
    ph = ",".join("?" * len(icols))
    isql = "INSERT OR IGNORE INTO insights (%s) VALUES (%s)" % (",".join(icols), ph)
    uvals = [k for k in MUTABLE if k in icols]
    usql = "UPDATE insights SET %s WHERE id=?" % ",".join("%s=?" % k for k in uvals)
    add_i = upd_i = 0
    for row in d["insights"]:
        i = row.get("id")
        if i not in cloud_upd:
            cur = c.execute(isql, [row.get(k) for k in icols])
            add_i += cur.rowcount if cur.rowcount > 0 else 0
        elif (row.get("updated_at") or "") > cloud_upd[i]:
            c.execute(usql, [row.get(k) for k in uvals] + [i])
            upd_i += 1

    eph = ",".join("?" * len(ecols))
    esql = "INSERT OR IGNORE INTO edges (%s) VALUES (%s)" % (",".join(ecols), eph)
    add_e = 0
    for row in d["edges"]:
        cur = c.execute(esql, [row.get(k) for k in ecols])
        add_e += cur.rowcount if cur.rowcount > 0 else 0
    c.commit()

    # 云端 -> 本地（同样规则）
    win_upd = {r["id"]: (r.get("updated_at") or "") for r in d["insights"]}
    win_edges = {(r["source_id"], r["target_id"], r["edge_type"]) for r in d["edges"]}
    cins = [dict(r) for r in c.execute("select %s from insights" % ",".join(icols))]
    cedg = [dict(r) for r in c.execute("select %s from edges" % ",".join(ecols))]
    to_win_i = [r for r in cins
                if r["id"] not in win_upd or (r.get("updated_at") or "") > win_upd[r["id"]]]
    to_win_e = [r for r in cedg
                if (r["source_id"], r["target_id"], r["edge_type"]) not in win_edges]
    push_i = push_e = 0
    if to_win_i or to_win_e:
        tmp = tempfile.mktemp(suffix=".json")
        json.dump({"insights": to_win_i, "edges": to_win_e,
                   "icols": icols, "ecols": ecols},
                  open(tmp, "w", encoding="utf-8"), ensure_ascii=False)
        if push(tmp, "import.json"):
            rc, out, err = win(WIN_PY % "import_all.py")
            if rc == 0:
                push_i, push_e = len(to_win_i), len(to_win_e)
                say("云端 -> 本地：" + (out.splitlines()[-1] if out else ""))
            else:
                say("本地导入失败：" + err[:200])
        os.unlink(tmp)

    # runtime 并集
    cl = json.load(open(os.path.join(CLOUD_RT, "memories.json"), encoding="utf-8"))
    cloud_entries = cl.get("entries", [])
    win_entries = d.get("runtime", [])
    union, seen = [], set()
    for e in win_entries + cloud_entries:
        k = norm_key(e.get("content", ""))
        if not e.get("content") or k in seen:
            continue
        seen.add(k)
        union.append(e)

    for e in union:
        e["importance"] = norm_importance(e.get("importance"))
        if e.get("target") not in ("memory", "user"):
            e["target"] = "memory"

    ukeys = [norm_key(e["content"]) for e in union]
    if ukeys != [norm_key(e["content"]) for e in cloud_entries] \
            and not runtime_guard(union, cloud_entries):
        say("runtime 未写盘（被护栏拦截），云端 memories.json 保持原样")
        c.close()
        return 0
    if ukeys != [norm_key(e["content"]) for e in cloud_entries]:
        tmp = os.path.join(CLOUD_RT, "memories.json.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"version": cl.get("version", 1), "entries": union}, f,
                      ensure_ascii=False, indent=2)
        os.replace(tmp, os.path.join(CLOUD_RT, "memories.json"))
        mem = [e for e in union if (e.get("target") or "memory") == "memory"]
        usr = [e for e in union if (e.get("target") or "memory") == "user"]
        for name, items in (("MEMORY.md", mem), ("USER.md", usr)):
            p = os.path.join(CLOUD_RT, name)
            txt = ("\n§\n".join(x["content"] for x in items) + "\n") if items else ""
            with open(p + ".tmp", "w", encoding="utf-8") as f:
                f.write(txt)
            os.replace(p + ".tmp", p)

    if ukeys != [norm_key(e["content"]) for e in win_entries]:
        tmp = tempfile.mktemp(suffix=".json")
        json.dump({"version": cl.get("version", 1), "entries": union},
                  open(tmp, "w", encoding="utf-8"), ensure_ascii=False)
        if push(tmp, "runtime.json"):
            rc, out, err = win(WIN_PY % "write_runtime.py")
            if rc == 0:
                say("runtime 并集 -> 本地：" + (out.splitlines()[-1] if out else ""))
            else:
                say("本地 runtime 写入失败：" + err[:200])
        os.unlink(tmp)

    if not (add_i or upd_i or add_e or push_i or push_e):
        say("无变化（insights=%d edges=%d runtime=%d）" % (len(cins), len(cedg), len(union)))
    else:
        say("完成：云端 新增%d/更新%d/边%d；本地 补%d/边%d；runtime=%d"
            % (add_i, upd_i, add_e, push_i, push_e, len(union)))
    c.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
