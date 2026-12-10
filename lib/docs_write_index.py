# -*- coding: utf-8 -*-
"""本地侧：把云端合并好的 index.json 落到本地。

读  C:\\Users\\<USER>\\.mnemon\\_sync\\docs_index_merged.json
写  C:\\Users\\<USER>\\.mnemon\\documents\\index.json

安全：写前备份为 index.json.bak-docssync，原子写（tmp + os.replace）。
"""
import json
import os
import shutil

BASE = os.path.expanduser(r"~\.mnemon")
INDEX = os.path.join(BASE, "documents", "index.json")
SRC = os.path.join(BASE, "_sync", "docs_index_merged.json")


def main():
    if not os.path.exists(SRC):
        print("ERR missing docs_index_merged.json")
        return 1
    try:
        with open(SRC, encoding="utf-8") as f:
            data = json.load(f)
    except Exception as e:
        print("ERR parse failed: %s" % e)
        return 1

    docs = data.get("documents", [])
    if not isinstance(docs, list) or not docs:
        print("ERR documents empty/invalid, refuse to write")
        return 1

    # 防呆：合并结果不应比本地现有条目大幅缩水
    old = 0
    try:
        with open(INDEX, encoding="utf-8") as f:
            old = len(json.load(f).get("documents", []))
    except Exception:
        pass
    if old and len(docs) < old * 0.9:
        print("ERR entry count shrank %d -> %d, refuse to write" % (old, len(docs)))
        return 1

    if os.path.exists(INDEX):
        try:
            shutil.copy2(INDEX, INDEX + ".bak-docssync")
        except OSError:
            pass
    tmp = INDEX + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, INDEX)
    print("DOCSINDEX written %d -> %d entries" % (old, len(docs)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
