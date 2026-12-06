#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
dsh-memory-sync —— 云端 DSH 与本地 DSH 的记忆双向同步（只这两端；WorkBuddy 由它自己的 21:00 任务接）

触发逻辑（每 10 分钟被 cron 叫醒，但只有"有事"才真同步）：
  · 本地 MEMORY.md 变了        -> 同步
  · 云端 mnemon MEMORY.md 变了 -> 同步
  · 云端 DSH 有新会话活动      -> 同步
  · 都没有                     -> 直接退出，不动文件
本地电脑关机 / 未登录 -> 2222 反向隧道不通 -> 跳过（记一行日志）

载体：
  本地 -> 云端：documents/active/local-dsh-longterm-*.md（整份镜像，重算 content_hash）
  云端 -> 本地：本地 MEMORY.md 的「云端事实」节（只替换这一节）
"""
import glob
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import datetime

# ── 环境配置：按你的部署改这里，或用环境变量覆盖 ───────────────────────
CLOUD_ROOT = os.environ.get("SYNC_CLOUD_ROOT", "/workspace/KhadaJhin")
KEY        = os.environ.get("SYNC_SSH_KEY", f"{CLOUD_ROOT}/keep/ssh/local_key")
WIN_USER    = os.environ.get("SYNC_WIN_USER", "<you>")
WIN_MEM     = os.environ.get("SYNC_WIN_MEM",     r"C://Users//<you>//Documents//deepseek-harness//default-workspace//MEMORY.md")
WIN_MEM_SCP = os.environ.get("SYNC_WIN_MEM_SCP", "/C:/Users/<you>/Documents/deepseek-harness/default-workspace/MEMORY.md")
CLOUD_MEM       = f"{CLOUD_ROOT}/home/.mnemon/runtime/MEMORY.md"
DOC_GLOB        = f"{CLOUD_ROOT}/home/.mnemon/documents/active/local-dsh-longterm-*.md"
CLOUD_DOC_INDEX = f"{CLOUD_ROOT}/home/.mnemon/documents/index.json"
SESS_DIR        = f"{CLOUD_ROOT}/apps/dsh/home/sessions"
STATE           = f"{CLOUD_ROOT}/keep/.memory-sync-state.json"
LOG             = f"{CLOUD_ROOT}/keep/logs/dsh-memory-sync.log"

OPTS = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no", "-o", "ConnectTimeout=10"]
SSH_BASE = ["-i", KEY, "-p", "2222"] + OPTS   # ssh 用小写 -p
SCP_BASE = ["-P", "2222", "-i", KEY] + OPTS   # scp 用大写 -P


def say(m):
    line = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S ") + m
    print(line, flush=True)
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(line + "\n")


def sha(s):
    return hashlib.sha256(s.strip().encode()).hexdigest()


SECRETS_LIST = f"{CLOUD_ROOT}/conf/secrets.list"

def _secrets():
    """读取需要拦截的明文凭据清单（每行一个值，忽略注释与空行）。"""
    try:
        out = []
        for ln in open(SECRETS_LIST, encoding="utf-8", errors="replace"):
            ln = ln.strip()
            if not ln or ln.startswith("#"):
                continue
            out.append(ln)
        return out
    except Exception:
        return []

def redact(text):
    """2026-11-18 新增：镜像写出前先脱敏。

    背景：secret-scan.sh 只在每天 06:00 洗一次云端记忆库，而本脚本每 10 分钟就可能
    用本地 MEMORY.md 整份覆盖镜像文档 —— 只要源头还带着明文，洗完几小时就会重新长回来
    （实测 11-17 洗掉、11-18 11:40 又出现 root/<YOUR_SSH_PASS>）。所以在写出路径上再挡一道。
    """
    n = 0
    for sec in _secrets():
        if not sec or sec not in text:
            continue
        n += text.count(sec)
        text = text.replace(sec, "\u2039\u5df2\u8131\u654f\u203a")
    if n:
        say("redact: 镜像写出前脱敏 %d 处明文凭据" % n)
    return text

def load_state():
    try:
        return json.load(open(STATE, encoding="utf-8"))
    except Exception:
        return {}


def save_state(st):
    json.dump(st, open(STATE, "w", encoding="utf-8"), ensure_ascii=False, indent=1)


def tunnel_ok():
    try:
        r = subprocess.run(["ssh"] + SSH_BASE + [f"{WIN_USER}@127.0.0.1", "echo", "OK"],
                           capture_output=True, timeout=30)
    except (subprocess.TimeoutExpired, OSError):
        # 2026-11-14：超时/找不到 ssh 以前会抛未捕获异常，被 cron 的 >/dev/null 吞掉，
        # 表现为"12 小时没有任何日志"，无法区分"没事发生"和"脚本挂了"。
        return False
    return r.returncode == 0 and b"OK" in r.stdout


def heartbeat(st, reason):
    """无变化时的静默心跳：只在状态里留 last_run，最多每 6 小时写一行日志。

    2026-11-14 增加。原版 changed=False 时直接 return，日志里没有任何痕迹，
    出问题只能靠猜。现在任何一次被 cron 叫醒都能在 state 里看到 last_run。
    """
    now = datetime.datetime.now()
    st["last_run"] = now.isoformat(timespec="seconds")
    try:
        save_state(st)
    except Exception:
        pass
    try:
        last = datetime.datetime.fromisoformat(st.get("last_beat", ""))
    except Exception:
        last = None
    if last is None or (now - last).total_seconds() >= 6 * 3600:
        st["last_beat"] = now.isoformat(timespec="seconds")
        try:
            save_state(st)
        except Exception:
            pass
        say("心跳：无变化（%s）" % reason)


def pull_local():
    tmp = tempfile.mktemp(suffix=".md")
    r = subprocess.run(["scp"] + SCP_BASE + [f"{WIN_USER}@127.0.0.1:" + WIN_MEM_SCP, tmp],
                       capture_output=True, timeout=90)
    if r.returncode != 0 or not os.path.exists(tmp):
        return None
    txt = open(tmp, encoding="utf-8", errors="replace").read()
    os.unlink(tmp)
    return txt


def push_local(text):
    tmp = tempfile.mktemp(suffix=".md")
    open(tmp, "w", encoding="utf-8", newline="").write(text)
    r = subprocess.run(["scp"] + SCP_BASE + [tmp, f"{WIN_USER}@127.0.0.1:" + WIN_MEM_SCP],
                       capture_output=True, timeout=120)
    os.unlink(tmp)
    return r.returncode == 0


def cloud_facts_block():
    raw = open(CLOUD_MEM, encoding="utf-8").read().strip()
    entries = [e.strip() for e in raw.split("\n§\n") if e.strip()]
    entries = [e for e in entries if "local-dsh/MEMORY-20261022.md" not in e]
    stamp = datetime.date.today().isoformat()
    out = ["## 云端事实（%s 自云端 DSH 同步，勿删）" % stamp, "",
           "> 由云端 dsh-memory-sync 自动维护；改这一节会被下次覆盖，请改云端 mnemon MEMORY.md。", ""]
    for i, e in enumerate(entries, 1):
        out += ["### 云端 %d" % i, e, ""]
    return "\n".join(out).strip()


def replace_facts_section(local_text):
    block = cloud_facts_block()
    out, skip = [], False
    for ln in local_text.split("\n"):
        if ln.startswith("## 云端事实（"):
            skip = True
            continue
        if skip and ln.startswith("## "):
            skip = False
        if not skip:
            out.append(ln)
    return "\n".join(out).rstrip() + "\n\n" + block + "\n"


def touch_cloud_index(fn, new_hash, size_bytes):
    """2026-11-19 修：镜像文档改写后，同步更新云端 documents/index.json 的 updatedAt。

    背景：dsh-memory-sync 只改文档 YAML 的 updated_at，dsh-docs-sync 只校准
    contentHash/sizeBytes，两端 index 的 updatedAt 都停在旧值。结果 docs-sync 判不出
    "哪一侧更新"，镜像改动永远不向本地传播（实测 local-dsh-longterm 卡在 11-18 旧版，
    WorkBuddy 侧 31 条 vs 沙箱 16 条，差异留存一整天无人发现）。
    这里改完文档立即把 index 的 updatedAt 推到当前时间，docs-sync 就能按较新侧传播。
    """
    try:
        idx = json.load(open(CLOUD_DOC_INDEX, encoding="utf-8"))
    except Exception as e:
        say("index 读取失败，跳过时间戳更新：%s" % e)
        return
    hit = None
    for d in idx.get("documents", []):
        if d.get("filename") == fn:
            hit = d
            break
    if hit is None:
        say("index 无 %s 条目，跳过时间戳更新" % fn)
        return
    now = datetime.datetime.now().strftime("%Y-%m-%dT%H:%M:%S.000Z")
    hit["updatedAt"] = now
    hit["contentHash"] = new_hash
    hit["sizeBytes"] = size_bytes
    tmp = CLOUD_DOC_INDEX + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(idx, f, ensure_ascii=False, indent=2)
    os.replace(tmp, CLOUD_DOC_INDEX)
    say("index 已校准 %s：updatedAt=%s" % (fn, now))


WIN_DOCS_SCP = f"/C:/Users/{WIN_USER}/.mnemon/documents"


def local_doc_same(fn, content):
    """比对本地 documents/active 里同名文件是否与 content 逐字节相同。"""
    dst = "%s/active/%s" % (WIN_DOCS_SCP.strip("/"), fn)
    tmp = tempfile.mktemp(suffix=".md")
    try:
        r = subprocess.run(["scp"] + SCP_BASE + [f"{WIN_USER}@127.0.0.1:" + dst, tmp],
                           capture_output=True, timeout=120)
        if r.returncode != 0 or not os.path.exists(tmp):
            return False
        with open(tmp, "rb") as f:
            return f.read() == content.encode("utf-8")
    finally:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass


def push_doc_to_local(fn, content):
    """2026-11-19 补：把镜像文档原样推回本地 DSH 的 documents/active。

    背景：dsh-docs-sync.py 用 EXCLUDE 把 local-dsh-longterm-* 排除在外（交给本脚本
    "单向维护"），但本脚本此前只写云端、从不写本地，于是云端镜像更新后本地永远停在
    旧版（实测本地卡在 11-18 73KB 版本，云端已是 65KB 新版，内容差 15 条记忆）。
    单向维护 = 本脚本负责云端与本地两侧都对齐。
    """
    dst = "%s/active/%s" % (WIN_DOCS_SCP.strip("/"), fn)
    tmp = tempfile.mktemp(suffix=".md")
    try:
        with open(tmp, "w", encoding="utf-8", newline="") as f:
            f.write(content)
        r = subprocess.run(["scp"] + SCP_BASE + [tmp, f"{WIN_USER}@127.0.0.1:" + dst],
                           capture_output=True, timeout=120)
        if r.returncode != 0:
            say("镜像->本地 %s 推送失败：%s" % (fn, (r.stderr or b"").decode()[:120]))
            return False
        return True
    finally:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass


def update_cloud_doc(local_text):
    files = glob.glob(DOC_GLOB)
    if not files:
        say("镜像文档不存在，跳过 本地->云端")
        return
    f = files[0]
    s = open(f, encoding="utf-8").read()
    m = re.match(r"^---\n(.*?)\n---\n(.*)$", s, re.S)
    fm, body = m.group(1), m.group(2)
    new_body = "# 本地 DSH 长期记忆（含云端事实节）\n\n" + redact(local_text).strip() + "\n"
    if new_body.strip() == body.strip():
        # 云端已是最新，但本地可能仍停在旧版（历史缺陷遗留），这里补一次对齐
        fn_ = os.path.basename(f)
        if not local_doc_same(fn_, "---\n" + fm + "\n---\n" + body):
            if push_doc_to_local(fn_, "---\n" + fm + "\n---\n" + body):
                say("镜像->本地：补齐旧版本（%d 字符）" % len(body))
        return
    new_hash = sha(new_body)
    fm = re.sub(r'content_hash:\s*"[0-9a-f]+"', 'content_hash: "%s"' % new_hash, fm)
    fm = re.sub(r'updated_at:\s*"[^"]*"',
                'updated_at: "%s"' % datetime.datetime.now().strftime("%Y-%m-%dT%H:%M:%S.000Z"), fm)
    content = "---\n" + fm + "\n---\n" + new_body
    open(f, "w", encoding="utf-8").write(content)
    touch_cloud_index(os.path.basename(f), new_hash, len(content.encode("utf-8")))
    if push_doc_to_local(os.path.basename(f), content):
        say("镜像->本地：已同步（%d 字符）" % len(new_body))
    say("本地->云端：已更新文档（%d 字符）" % len(new_body))


def push_cloud_facts(local_text):
    new = redact(replace_facts_section(local_text))
    if new.strip() == local_text.strip():
        return
    ok = push_local(new)
    say("云端->本地：" + ("已写入" if ok else "写入失败") + "（%d 字符）" % len(new))


def session_sig():
    """云端 DSH 会话活动指纹：桶内会话数 + 最新 mtime"""
    newest, count = 0, 0
    for root, dirs, files in os.walk(SESS_DIR):
        for fn in files:
            count += 1
            p = os.path.join(root, fn)
            try:
                newest = max(newest, int(os.path.getmtime(p)))
            except OSError:
                pass
    return "%d-%d" % (count, newest)


def main():
    st = load_state()
    cloud_text = open(CLOUD_MEM, encoding="utf-8").read()
    c_hash = sha(cloud_text)
    s_sig = session_sig()

    if not tunnel_ok():
        say("跳过：本地离线（2222 隧道不通）")
        return 0

    local_text = pull_local()
    if local_text is None:
        say("跳过：读取本地 MEMORY.md 失败")
        return 1
    l_hash = sha(local_text)

    changed = (l_hash != st.get("local_hash")) or (c_hash != st.get("cloud_hash")) \
              or (s_sig != st.get("sess_sig"))
    if not changed:
        heartbeat(st, "无变化")
        return 0

    # 云端 -> 本地（先推，保证本地拿到最新云端事实）
    push_cloud_facts(local_text)

    # 本地可能被刚才的推送改过，重新读一次再镜像到云端
    local2 = pull_local()
    if local2 is None:
        local2 = local_text
    update_cloud_doc(local2)

    save_state({"local_hash": sha(local2), "cloud_hash": c_hash, "sess_sig": s_sig,
                "at": datetime.datetime.now().isoformat(timespec="seconds")})
    return 0


if __name__ == "__main__":
    # 2026-11-14：cron 里是 >/dev/null 2>&1，未捕获异常会彻底消失（既没日志也没痕迹）。
    # 这里兜住所有异常写进 LOG，保证"脚本挂了"和"没事发生"永远能区分开。
    try:
        sys.exit(main())
    except Exception:
        import traceback
        try:
            say("异常退出：\n" + traceback.format_exc())
        except Exception:
            pass
        sys.exit(1)
