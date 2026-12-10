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
import io
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import datetime

# ---------- 脱敏闸门（2026-12-10 新增）----------
# 为什么必须有：本脚本是「本地 mnemon.db <-> 云端 mnemon.db」的双向通道，
# 并集写回时明文会跟着流到对端（2026-12-10 实测 insights.content 里就有
# <样例口令> / 裸口令 这类从对端流进来的明文）。写回前逐条清洗，
# 与 keep/secret-scan-inner.sh、WorkBuddy 侧 redact.mjs 用同一套规则和占位符。
PH = "\u2039\u5df2\u8131\u654f\u203a"  # ‹已脱敏›
LABEL = r"(?<![A-Za-z])(?:\u5bc6\u7801|\u53e3\u4ee4|password|passwd|pwd)\s*(?:\u5df2|\u88ab)?\s*(?:\u91cd\u7f6e\u4e3a|\u91cd\u7f6e\u6210|\u91cd\u8bbe\u4e3a|\u6539\u6210|\u6539\u4e3a|\u8bbe\u4e3a|\u8bbe\u7f6e\u4e3a|\u662f|\u4e3a|[:\uff1a=])?\s*"
VALUE = r"(?!\.)[A-Za-z0-9!@#$%^&*._+-]{4,64}"
TECH = {"securitycenter2","securitycenter","cimv2","subscription","default",
        "standardcimv2","wmi","directory","rsop","policy","hardware","applications"}

def _load_secrets():
    vals = []
    try:
        with io.open("/workspace/KhadaJhin/conf/secrets.list", encoding="utf-8", errors="replace") as f:
            for line in f:
                v = line.strip()
                if v and not v.startswith("#") and len(v) >= 5:
                    vals.append(v)
    except Exception:
        pass
    return sorted(set(vals), key=len, reverse=True)

SECRETS = _load_secrets()
_RULES = [
    (re.compile(r"(?<![\w])((?:root|admin|ubuntu|centos|debian)\s*[/:\uff1a]\s*)([A-Za-z0-9]{4,24})(?!\w)"),
     lambda m: (m.group(1) + PH) if (re.search(r"\d", m.group(2)) and m.group(2).lower() not in TECH) else None),
    (re.compile("(%s)([*`]{1,3})(%s)([*`]{1,3})" % (LABEL, VALUE), re.I),
     lambda m: (m.group(1) + m.group(2) + PH + m.group(4)) if re.search(r"[\d!@#$%^&*]", m.group(3)) else None),
    (re.compile("(%s)(%s)" % (LABEL, VALUE), re.I),
     lambda m: (m.group(1) + PH) if re.search(r"[\d!@#$%^&*]", m.group(2)) else None),
    (re.compile(r"\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,})\b"),
     lambda m: PH),
    (re.compile(r"((?:api[_-]?key|access[_-]?token|token|secret)\s*[:\uff1a=]\s*)([A-Za-z0-9._\-+/=]{12,})", re.I),
     lambda m: m.group(1) + PH),
]

def redact(text):
    if not isinstance(text, str) or not text:
        return text, 0
    out = text
    hits = 0
    for rx, fn in _RULES:
        def _sub(m):
            nonlocal hits
            r = fn(m)
            if r is None or r == m.group(0):
                return m.group(0)
            hits += 1
            return r
        out = rx.sub(_sub, out)
    for sec in SECRETS:
        c = out.count(sec)
        if c:
            hits += c
            out = out.replace(sec, PH)
    return out, hits

REDACT_FIELDS = {"content", "entities", "detail", "text", "body"}

def redact_row(row):
    """对 dict 里的脱敏字段做清洗；返回 (row, hits)。仅处理 str 值。"""
    total = 0
    for k in list(row.keys()):
        v = row.get(k)
        if isinstance(v, str) and k.lower() in REDACT_FIELDS:
            nv, h = redact(v)
            if h:
                row[k] = nv
                total += h
    return row, total

KEY = "/workspace/KhadaJhin/keep/ssh/win_local"  # 单钥化 2026-12-09：唯一私钥 keep/ssh/win_local
CLOUD_DB = "/workspace/KhadaJhin/home/.mnemon/data/default/mnemon.db"
CLOUD_RT = "/workspace/KhadaJhin/home/.mnemon/runtime"
WIN_TMP = "/<YOUR_HOME>/.mnemon/_sync"
WIN_PY = r"python <YOUR_HOME>\.mnemon\_sync\%s"
LOG = "/workspace/KhadaJhin/keep/logs/dsh-memory-merge.log"

# 2026-11-19 加：runtime 条目数跌幅护栏。
# 事故背景：11-18 19:35 本地导出 runtime 从 48 条静默掉到 28 条（idleReview 精简，
# 无任何告警）。本脚本按"并集"写回，云端 memories.json 跟着从 45 条缩到 30 条，
# memory 类 31→16，丢掉 cpolar 串行 / 沙箱持久化 / 对外入口 / 反向隧道 等核心铁律，
# 再经 dsh-memory-sync 传导到本地 DSH 与 WorkBuddy，一整天无人发现。
# 现在：写盘前先比条目数，跌幅超阈值就拒绝覆盖、留存现场快照并写告警日志。
RUNTIME_SHRINK_RATIO = 0.85      # 允许的最大保留比例，低于它即判定为异常掉条
ALERT_LOG = "/workspace/KhadaJhin/keep/logs/memory-coverage-alert.log"

MUTABLE = ("content", "category", "importance", "tags", "entities", "source",
           "deleted_at", "updated_at", "effective_importance")

OPTS = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no", "-o", "ConnectTimeout=10"]
SSH = ["ssh", "-i", KEY, "-p", "2222"] + OPTS
SCP = ["scp", "-P", "2222", "-i", KEY] + OPTS
# 2026-12-10 20:20 修：原来写 127.0.0.1（v4），但 sshd 把 -R 2222 绑在 [::1]:2222，
# v4 连 v6 回环不通 → win_up() 恒 False → 整轮"正常跳过"，今天 66 次离线、58 次导出失败。
WIN = "<USER>@localhost"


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
    _red_hits = 0
    for row in d["insights"]:
        row, _h = redact_row(row)
        _red_hits += _h
        i = row.get("id")
        if i not in cloud_upd:
            cur = c.execute(isql, [row.get(k) for k in icols])
            add_i += cur.rowcount if cur.rowcount > 0 else 0
        elif (row.get("updated_at") or "") > cloud_upd[i]:
            c.execute(usql, [row.get(k) for k in uvals] + [i])
            upd_i += 1
    if _red_hits:
        say("脱敏闸门：本地导出 insights 清洗 %d 处" % _red_hits)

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

    # 反向脱敏闸门（2026-12-10）：云端库里若有明文，推给本地之前先洗一遍；
    # 同时把云端库自身那一行也改成脱敏值，否则下一轮又会以「原文」推一次，永远清不掉。
    _red_out = 0
    _red_rows = []
    for r in to_win_i:
        r2, h = redact_row(r)
        if h:
            _red_out += h
            _red_rows.append((r2["id"], {k: r2[k] for k in REDACT_FIELDS if k in r2}))
            r.clear(); r.update(r2)
    if _red_rows:
        _uvals = [k for k in MUTABLE if k in REDACT_FIELDS and k in icols]
        for _rid, _kv in _red_rows:
            _sets = ",".join("%s=?" % k for k in _kv)
            c.execute("UPDATE insights SET %s WHERE id=?" % _sets, [_kv[k] for k in _kv] + [_rid])
        c.commit()
        say("脱敏闸门：云端导出清洗 %d 处（%d 行，已回写云端库）" % (_red_out, len(_red_rows)))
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
