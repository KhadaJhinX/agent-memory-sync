# -*- coding: utf-8 -*-
"""本地侧：输出 documents 清单（active/*.md 的 md5 / size / contentHash）与 index.json 内容，
供沙箱 dsh-docs-sync.py 做并集比对，并据 contentHash 校准本地侧索引。

输出：C:\\Users\\<USER>\\.mnemon\\_sync\\docs_manifest.json
    {"files": {"<filename>": {"md5": "...", "size": 123, "contentHash": "..."}, ...},
     "index": { ...documents/index.json 原样... }}
"""
import hashlib
import json
import os
import re

BASE = os.path.expanduser(r"~\.mnemon")
DOCS = os.path.join(BASE, "documents")
ACTIVE = os.path.join(DOCS, "active")
INDEX = os.path.join(DOCS, "index.json")
OUT = os.path.join(BASE, "_sync", "docs_manifest.json")


FM = re.compile(rb"\A---\r?\n.*?\r?\n---\r?\n", re.S)


def body_hash(p):
    """mnemon 口径：sha256(frontmatter 之后的正文 .strip())，基于落盘原始字节，
    与云端 dsh-docs-sync.py 的 body_hash 完全一致。"""
    with open(p, "rb") as f:
        data = f.read()
    m = FM.match(data)
    body = data[m.end():] if m else data
    return hashlib.sha256(body.strip()).hexdigest(), len(data)


def md5f(p):
    """裸 md5，与云端 dsh-docs-sync.py 同口径（按原始字节，不做换行归一化）。
    mnemon 的 contentHash 基于落盘原始字节，若这里归一化会导致云端判定文件过期。"""
    h = hashlib.md5()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    files = {}
    for fn in os.listdir(ACTIVE):
        if not fn.endswith(".md"):
            continue
        p = os.path.join(ACTIVE, fn)
        try:
            h, sz = body_hash(p)
            files[fn] = {"md5": md5f(p), "size": sz, "contentHash": h}
        except OSError:
            continue

    try:
        with open(INDEX, encoding="utf-8") as f:
            index = json.load(f)
    except Exception as e:
        index = {"version": 1, "documents": []}
        print("WARN local index unreadable: %s" % e)

    payload = {"files": files, "index": index}
    tmp = OUT + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)
    os.replace(tmp, OUT)
    print("DOCMANIFEST files=%d index=%d"
          % (len(files), len(index.get("documents", []))))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
