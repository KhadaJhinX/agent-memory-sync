#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""dsh-docs-sync —— 沙箱 DSH 与本地 DSH 的 documents 档案层双向补齐

背景（2026-11-17 排查结论）：
  "每 10 分钟同步全部记忆"实际只同步了两样：
    · dsh-memory-sync.py  → MEMORY.md 双向
    · dsh-memory-merge.py → mnemon.db insights/edges + runtime memories.json
  documents/active 下的 .md 档案（mnemon 自动提取的知识文档）**从来没同步过**：
    实测云端 343 篇 vs 本地 321 篇；且 workbuddy-*.md 有 7 篇本地每晚 21:00 还在更新、
    云端却停在 11-13 的旧快照（sync-wb-docs.py 于 2026-11-16 被 pause）。

  本脚本补齐这一层。以 filename 为键做**并集**：
    · 仅一端有            → 复制到另一端
    · 两端都有但内容不同  → 按 index.json 的 updatedAt 取较新一侧覆盖另一侧
  然后把两端 index.json 合并成同一份（按 filename 去重，取 updatedAt 较新的条目），
  否则 .md 补进去了但 doc-search 看不到。

换行与 contentHash 口径（2026-11-17 实测踩坑，务必按此实现）：
  本地 mnemon 写 CRLF、沙箱 mnemon 写 LF；同一篇档案字节不同但语义一致。
  mnemon 的 contentHash = sha256(frontmatter 之后的正文 .strip())，**基于落盘原始字节**
  （实测：本地 CRLF 文件 hash 对 CRLF 正文成立，云端 LF 文件对 LF 正文成立）。
  因此：
    · 比对用**裸 md5**，复制**按原始字节原样搬**——不做任何换行转换，
      否则云端文件的 contentHash 立刻失效（实测 workbuddy-user-memory-60942522.md
      转 LF 后 66183B -> 65310B，hash 对不上）。
    · 复制完成后，统一按云端落盘字节重算 contentHash / sizeBytes 写进合并后的 index。
      同步收敛后两端字节完全相同，一份 index 对两端就都成立。

不碰的东西：
  · local-dsh-longterm-*.md —— 由 dsh-memory-sync.py 单向维护（本地 MEMORY.md 的镜像），
    本脚本若也传会与它互相覆盖。
  · mnemon.db / runtime/ —— 由 dsh-memory-merge.py 负责。

安全：
  · index.json 写前备份为 index.json.bak-docssync，原子写（tmp + os.replace）
  · 本地离线（2222 隧道不通）→ 整轮跳过，只记一行日志
  · 无变化时不写任何文件，日志静默（6 小时才打一条 heartbeat）
  · --dry 只打印计划，不动任何文件
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import datetime
import time

KEY = "/workspace/KhadaJhin/keep/ssh/win_local"
CLOUD_DOCS = "/workspace/KhadaJhin/home/.mnemon/documents"
CLOUD_ACTIVE = os.path.join(CLOUD_DOCS, "active")
CLOUD_INDEX = os.path.join(CLOUD_DOCS, "index.json")
WIN_DOCS_SCP = "/<YOUR_HOME>/.mnemon/documents"
WIN_TMP = "/<YOUR_HOME>/.mnemon/_sync"
WIN_PY = r"python <YOUR_HOME>\.mnemon\_sync\%s"
# 2026-12-10 18:58：由 127.0.0.1 改 localhost。
#   sshd 的 -R 2222 在 GatewayPorts clientspecified 下只绑 [::1]，写死 v4 就连不上；
#   docs-sync 会整轮跳过且不刷心跳 —— 那天 `.hb-dsh-docs-sync 94min stale` 就是它。
#   不用 ::1：WIN 参与 `host:path` 拼装，冒号会破坏解析；localhost 自动回退 v4/v6。
WIN = "<USER>@localhost"
LOG = "/workspace/KhadaJhin/keep/logs/dsh-docs-sync.log"
HB = "/workspace/KhadaJhin/keep/.hb-dsh-docs-sync"          # 每轮刷新 mtime，供 healthcheck 判活
LOGGAP = "/workspace/KhadaJhin/keep/.hb-dsh-docs-sync.loggap"  # 上次"一致"日志时间
HB_LOG_GAP = 6 * 3600          # 无变化时最多每 6 小时打一条心跳日志

# 交给 dsh-memory-sync.py 单向维护，本脚本不参与
EXCLUDE = re.compile(r"^local-dsh-longterm-.*\.md$")

OPTS = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no", "-o", "ConnectTimeout=10", "-o", "LogLevel=ERROR"]
SSH = ["ssh", "-i", KEY, "-p", "2222"] + OPTS
SCP = ["scp", "-P", "2222", "-i", KEY] + OPTS

DRY = "--dry" in sys.argv


def say(msg):
    line = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S ") + msg
    print(line, flush=True)
    if DRY:
        return
    try:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def beat():
    """心跳：本脚本无变化时完全静默，mtime 会被巡检误判 stale。"""
    if DRY:
        return
    try:
        with open(HB, "w") as f:
            f.write(str(int(datetime.datetime.now().timestamp())))
    except OSError:
        pass


def gap_ok():
    """无变化时是否到了该打一条心跳日志的时间（防日志被刷屏）。"""
    if DRY:
        return True
    try:
        last = int(open(LOGGAP).read().strip())
    except (OSError, ValueError):
        return True
    return (time.time() - last) >= HB_LOG_GAP


def gap_mark():
    if DRY:
        return
    try:
        with open(LOGGAP, "w") as f:
            f.write(str(int(time.time())))
    except OSError:
        pass


def md5f(p):
    """裸 md5：按原始字节。不做换行归一化——见文件头换行口径说明。"""
    h = hashlib.md5()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


FM = re.compile(rb"\A---\r?\n.*?\r?\n---\r?\n", re.S)


def body_hash(p):
    """mnemon 口径：sha256(frontmatter 之后的正文 .strip())，基于落盘原始字节。"""
    with open(p, "rb") as f:
        data = f.read()
    m = FM.match(data)
    body = data[m.end():] if m else data
    return hashlib.sha256(body.strip()).hexdigest(), len(data)



def win(cmd, timeout=180):
    try:
        r = subprocess.run(SSH + [WIN, cmd], capture_output=True, text=True,
                           errors="replace", timeout=timeout)
        return r.returncode, (r.stdout or "").strip(), (r.stderr or "").strip()
    except (subprocess.TimeoutExpired, OSError) as e:
        return 1, "", str(e)


def tunnel_ok():
    rc, out, _ = win("echo OK")
    return rc == 0 and "OK" in out


def push_tmp(local, name):
    r = subprocess.run(SCP + [local, "%s:%s/%s" % (WIN, WIN_TMP.strip("/"), name)],
                       capture_output=True, text=True, timeout=300)
    if r.returncode != 0:
        say("推送 %s 失败：%s" % (name, (r.stderr or "").strip()[:120]))
    return r.returncode == 0


def pull_tmp(name, local):
    r = subprocess.run(SCP + ["%s:%s/%s" % (WIN, WIN_TMP.strip("/"), name), local],
                       capture_output=True, text=True, timeout=300)
    if r.returncode != 0:
        say("拉取 %s 失败：%s" % (name, (r.stderr or "").strip()[:120]))
    return r.returncode == 0


def push_doc_cloud_to_local(fn):
    """云端 -> 本地，原样字节搬运。"""
    r = subprocess.run(SCP + [os.path.join(CLOUD_ACTIVE, fn),
                              "%s:%s/active/%s" % (WIN, WIN_DOCS_SCP.strip("/"), fn)],
                       capture_output=True, text=True, timeout=180)
    if r.returncode != 0:
        say("云端->本地 %s 失败：%s" % (fn, (r.stderr or "").strip()[:120]))
    return r.returncode == 0


def pull_doc_local_to_cloud(fn):
    """本地 -> 云端，**原样字节**搬运（不转换行，否则 contentHash 失效）。"""
    dst = os.path.join(CLOUD_ACTIVE, fn)
    fd, tmp = tempfile.mkstemp(dir=CLOUD_ACTIVE, prefix=".docsync-", suffix=".tmp")
    os.close(fd)
    try:
        r = subprocess.run(SCP + ["%s:%s/active/%s" % (WIN, WIN_DOCS_SCP.strip("/"), fn), tmp],
                           capture_output=True, text=True, timeout=180)
        if r.returncode != 0:
            say("本地->云端 %s 拉取失败：%s" % (fn, (r.stderr or "").strip()[:120]))
            return False
        with open(tmp, "rb") as f:
            data = f.read()
        if not data.strip():
            say("本地->云端 %s 跳过：内容为空（防清空）" % fn)
            return False
        if data != data.replace(b"\r\n", b"\n"):
            say("提示 %s 本地是 CRLF，原样上传（云端将按字节保留）" % fn)
        os.chmod(tmp, 0o644)
        os.replace(tmp, dst)
        return True
    except OSError as e:
        say("本地->云端 %s 写盘失败：%s" % (fn, e))
        return False
    finally:
        if os.path.exists(tmp) and os.path.basename(tmp).startswith(".docsync-"):
            try:
                os.unlink(tmp)
            except OSError:
                pass


def scan_cloud():
    out = {}
    for fn in os.listdir(CLOUD_ACTIVE):
        if not fn.endswith(".md") or EXCLUDE.match(fn) or fn.startswith(".docsync-"):
            continue
        p = os.path.join(CLOUD_ACTIVE, fn)
        try:
            out[fn] = {"md5": md5f(p), "size": os.path.getsize(p)}
        except OSError:
            continue
    return out


def merge_index(cindex, lindex):
    cd = {d.get("filename"): d for d in cindex.get("documents", []) if d.get("filename")}
    ld = {d.get("filename"): d for d in lindex.get("documents", []) if d.get("filename")}
    merged = {}
    for fn in set(cd) | set(ld):
        a, b = cd.get(fn), ld.get(fn)
        if a and b:
            merged[fn] = a if (a.get("updatedAt") or "") >= (b.get("updatedAt") or "") else b
        else:
            merged[fn] = a or b
    return {"version": cindex.get("version", 1),
            "documents": [merged[k] for k in sorted(merged)]}


def parse_fm(p):
    """极简 frontmatter 解析：只取补索引要用的几个标量字段。
    值在文件里都是 JSON 双引号字符串，直接 json.loads 比引 yaml 稳。"""
    with open(p, "rb") as f:
        data = f.read()
    m = FM.match(data)
    if not m:
        return {}
    out = {}
    for line in data[m.end(0) - len(m.group(0)):m.end()].decode("utf-8", "replace").splitlines():
        if ":" not in line or line.startswith(" ") or line.startswith("-") or line.strip() == "---":
            continue
        k, v = line.split(":", 1)
        v = v.strip()
        if not v:
            continue
        try:
            out[k.strip()] = json.loads(v)
        except ValueError:
            out[k.strip()] = v.strip('"')
    return out


def ensure_entries(merged):
    """孤儿文件补索引：.md 在 active 里但 index 没有条目 -> doc-search 检索不到。

    实测 android-c2-v1-1-5-host-t-2026-11-13-08dfb6ac.md 就是这种（本地 322 文件 / 321 条）。
    """
    have = {d.get("filename") for d in merged.get("documents", [])}
    added = 0
    for fn in sorted(os.listdir(CLOUD_ACTIVE)):
        if not fn.endswith(".md") or EXCLUDE.match(fn) or fn.startswith(".docsync-") or fn in have:
            continue
        p = os.path.join(CLOUD_ACTIVE, fn)
        fm = parse_fm(p)
        h, sz = body_hash(p)
        ts = fm.get("updated_at") or fm.get("created_at") or \
            datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        merged["documents"].append({
            "id": fm.get("id") or ("local-" + hashlib.md5(fn.encode()).hexdigest()[:8]),
            "title": fm.get("title") or fn[:-3],
            "description": fm.get("description") or "",
            "status": fm.get("status") or "active",
            "filename": fn,
            "relativePath": "documents/active/" + fn,
            "sourcePaths": fm.get("source_paths") or [],
            "sessionIds": fm.get("session_ids") or [],
            "createdAt": fm.get("created_at") or ts,
            "updatedAt": ts,
            "lastAccessedAt": ts,
            "revision": 1,
            "contentHash": h,
            "sizeBytes": sz,
            "memoryBodyIds": fm.get("memory_body_ids") or [],
        })
        added += 1
        say("孤儿文件补索引：%s" % fn)
    merged["documents"].sort(key=lambda d: d.get("filename") or "")
    return added


def stamp_from_manifest(merged, mfiles):
    """按本地清单的 contentHash/size 校准本地侧索引。

    为什么需要两份索引：
      绝大多数同步收敛后两端字节相同、一份索引即可；唯一例外是
      local-dsh-longterm-*.md —— 它由 dsh-memory-sync.py 单向维护（本地 MEMORY.md 镜像），
      两端正文本来就不同（实测云端 68546B / 本地 67708B），如果共用一份索引，
      必然有一端的 contentHash 过期（实测云端索引停在 60556）。
      所以：云端索引按云端字节校准，本地索引按本地清单校准，各自成立。
    """
    fixed = 0
    for d in merged.get("documents", []):
        fn = d.get("filename")
        if not fn or fn not in mfiles:
            continue
        h, sz = mfiles[fn].get("contentHash"), mfiles[fn].get("size")
        if not h:
            continue
        if d.get("contentHash") != h or d.get("sizeBytes") != sz:
            d["contentHash"] = h
            d["sizeBytes"] = sz
            fixed += 1
    return fixed


def stamp(merged):
    """按云端落盘字节重算 contentHash / sizeBytes。

    同步收敛后两端字节完全相同，因此一份 index 对两端都成立。
    不做这一步的后果：复制是按某一端字节搬的，而 index 里存的是另一端算出的 hash，
    云端 mnemon 会认为文件已过期（实测 workbuddy-user-memory-60942522.md hashOK=False）。
    """
    fixed = 0
    for d in merged.get("documents", []):
        fn = d.get("filename")
        if not fn:
            continue
        # 注意：这里**不能**跳过 EXCLUDE（local-dsh-longterm-*）。
        # 它由 dsh-memory-sync.py 维护正文，但索引元数据没人管：实测云端文件 68546B、
        # 索引却停在 60556B，contentHash 全错。本函数只改元数据、不碰正文，安全。
        p = os.path.join(CLOUD_ACTIVE, fn)
        if not os.path.exists(p):
            continue
        try:
            h, sz = body_hash(p)
        except OSError:
            continue
        if d.get("contentHash") != h or d.get("sizeBytes") != sz:
            d["contentHash"] = h
            d["sizeBytes"] = sz
            fixed += 1
    return fixed


def write_index(path, data):
    if DRY:
        return
    if os.path.exists(path):
        try:
            shutil.copy2(path, path + ".bak-docssync")
        except OSError:
            pass
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def index_sig(idx):
    """签名里必须带 contentHash/sizeBytes，否则"只校准 hash"的改动不会触发写盘。"""
    docs = idx.get("documents", [])
    return "%d-%s" % (len(docs), hashlib.sha256(
        json.dumps([[d.get("filename"), d.get("updatedAt"), d.get("contentHash"),
                     d.get("sizeBytes")] for d in docs],
                   ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:16])


HEAL_DIR = "/workspace/KhadaJhin/keep/mnemon-local"   # 本地辅助脚本的灾备副本（在备份范围内）


def heal_local_scripts():
    """本地配套脚本缺失/被杀软吞掉时，从沙箱 keep/mnemon-local/ 推回去重试一次。

    C:\\Users\\<USER>\\.mnemon\\_sync\\ 不在任何备份范围内（沙箱备份只覆盖 /workspace/KhadaJhin
    的七个目录），脚本丢了就等于整条同步链断掉。所以 keep/mnemon-local/ 存一份副本，
    这里做自愈。正常路径不触发，零额外开销。
    """
    ok = True
    for name in ("docs_manifest.py", "docs_write_index.py"):
        src = os.path.join(HEAL_DIR, name)
        if not os.path.exists(src):
            continue
        if not push_tmp(src, name):
            ok = False
    return ok


def main():
    if not tunnel_ok():
        say("跳过：本地离线（2222 隧道不通）")
        return 0
    beat()

    rc, out, err = win(WIN_PY % "docs_manifest.py")
    if rc != 0:
        say("本地清单失败，尝试自愈重推脚本：%s %s" % (out[:150], err[:150]))
        heal_local_scripts()
        rc, out, err = win(WIN_PY % "docs_manifest.py")
    if rc != 0:
        say("本地清单仍失败：%s %s" % (out[:200], err[:200]))
        return 1
    tmp = tempfile.mktemp(suffix=".json")
    if not pull_tmp("docs_manifest.json", tmp):
        return 1
    try:
        with open(tmp, encoding="utf-8") as f:
            man = json.load(f)
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass
    # 本地清单成功时不记日志：每 10 分钟一条会把日志刷满，只在真有变化时写

    cloud = scan_cloud()
    lfiles = {k: v for k, v in man.get("files", {}).items() if not EXCLUDE.match(k)}
    lindex = man.get("index") or {"version": 1, "documents": []}
    try:
        with open(CLOUD_INDEX, encoding="utf-8") as f:
            cindex = json.load(f)
    except Exception as e:
        say("云端 index 读取失败：%s" % e)
        return 1

    cidx_upd = {d.get("filename"): (d.get("updatedAt") or "")
                for d in cindex.get("documents", []) if d.get("filename")}
    lidx_upd = {d.get("filename"): (d.get("updatedAt") or "")
                for d in lindex.get("documents", []) if d.get("filename")}
    # 签名必须在 stamp 之前取：merge_index 复用同一批 dict 对象，
    # stamp 是原地修改，会把"改动前"的签名一起改掉 -> 签名恒等 -> 索引永远写不下去。
    cindex_sig0 = index_sig(cindex)
    lindex_sig0 = index_sig(lindex)

    to_local, to_cloud = [], []
    for fn in set(cloud) & set(lfiles):
        if cloud[fn]["md5"] != lfiles[fn]["md5"]:
            if (lidx_upd.get(fn) or "") >= (cidx_upd.get(fn) or ""):
                to_cloud.append(fn)
            else:
                to_local.append(fn)
    to_local += sorted(set(cloud) - set(lfiles))
    to_cloud += sorted(set(lfiles) - set(cloud))

    if DRY:
        say("[DRY] 云端 %d / 本地 %d；本地->云端 %d，云端->本地 %d"
            % (len(cloud), len(lfiles), len(to_cloud), len(to_local)))
        for fn in sorted(to_cloud):
            say("[DRY] 本地->云端 %s" % fn)
        for fn in sorted(to_local):
            say("[DRY] 云端->本地 %s" % fn)
        return 0

    ok_c = ok_l = 0
    for fn in to_cloud:
        if pull_doc_local_to_cloud(fn):
            ok_c += 1
    for fn in to_local:
        if push_doc_cloud_to_local(fn):
            ok_l += 1

    if to_cloud or to_local:
        say("文件：本地->云端 %d/%d，云端->本地 %d/%d"
            % (ok_c, len(to_cloud), ok_l, len(to_local)))

    # index 合并（两端写成同一份，local-dsh-longterm 除外按端校准）
    merged = merge_index(cindex, lindex)
    nadd = ensure_entries(merged)
    if nadd:
        say("index 补孤儿条目：%d 条" % nadd)
    nfix = stamp(merged)
    idx_changed = False
    if index_sig(merged) != cindex_sig0:
        write_index(CLOUD_INDEX, merged)
        say("云端 index 已写入：%d 条（校准 %d 条 hash/size）"
            % (len(merged["documents"]), nfix))
        idx_changed = True

    # 本地侧索引：同一份结构，但按本地字节校准
    allfiles = man.get("files", {})
    lmerged = json.loads(json.dumps(merged))
    stamp_from_manifest(lmerged, allfiles)
    if index_sig(lmerged) != lindex_sig0:
        p = tempfile.mktemp(suffix=".json")
        with open(p, "w", encoding="utf-8") as f:
            json.dump(lmerged, f, ensure_ascii=False)
        if push_tmp(p, "docs_index_merged.json"):
            rc2, out2, err2 = win(WIN_PY % "docs_write_index.py")
            if rc2 != 0:
                heal_local_scripts()
                rc2, out2, err2 = win(WIN_PY % "docs_write_index.py")
            if rc2 != 0:
                say("本地 index 写入失败：%s %s" % (out2[:150], err2[:150]))
            else:
                say("本地 index 已写入：" + (out2.splitlines()[-1] if out2 else ""))
                idx_changed = True
        try:
            os.unlink(p)
        except OSError:
            pass

    if not to_cloud and not to_local and not idx_changed and not nadd:
        # 无变化时静默；6 小时打一条心跳，便于确认任务还活着
        if gap_ok():
            say("documents 已一致（云 %d / 本 %d 篇）" % (len(cloud), len(lfiles)))
            gap_mark()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        import traceback
        try:
            say("异常退出：\n" + traceback.format_exc())
        except Exception:
            pass
        sys.exit(1)
