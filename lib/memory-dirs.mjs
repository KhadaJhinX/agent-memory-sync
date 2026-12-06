/**
 * 记忆目录发现（sync / 清洗脚本共用同一口径）
 *
 * 为什么要抽出来：2026-11-18 之前 sync 只读 `~/WorkBuddy/<ws>/.workbuddy/memory` 一层，
 * 会话目录被移进 `_archive_sessions/` 后 66 个文件被静默漏扫。清洗脚本如果要复用
 * 「哪些目录算记忆」的判断，抄一份就等于把同一个 bug 埋两遍 —— 所以放这里。
 *
 * 口径：
 *   - 递归找所有 `<父>/.workbuddy/memory` 目录，深度上限 MAX_DEPTH
 *   - 跳过 node_modules / .git
 *   - 命中 memory 后不再下钻，因此 memory/automations/<id>/memory.md 天然被排除
 *     （自动化执行流水，每天变、属流程噪声而非知识），但会单独计数便于观测
 */

import { readdirSync } from "node:fs";
import { join, basename, dirname } from "node:path";

export const MAX_DEPTH = 6;

/**
 * @param {Array<{path: string, label?: string}>} roots 根目录，label 用于区分同名工作区
 * @returns {{dirs: Array<{label: string, rel: string, dir: string, ws: string}>, skippedAutomations: string[]}}
 */
export function collectMemoryDirs(roots) {
  const dirs = [];
  const skippedAutomations = [];

  const walk = (root, label, rel, depth) => {
    if (depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name === "node_modules" || e.name === ".git") continue;
      const sub = rel ? join(rel, e.name) : e.name;
      const parentName = rel ? basename(rel) : "";

      if (e.name === "memory" && parentName === ".workbuddy") {
        const relWs = dirname(sub).replace(/\\/g, "/");
        dirs.push({
          label,
          rel: sub,
          dir: join(root, sub),
          ws: label ? `${label}/${relWs}` : relWs,
        });
        try {
          for (const inner of readdirSync(join(root, sub), { withFileTypes: true })) {
            if (inner.isDirectory() && inner.name === "automations") {
              skippedAutomations.push(join(root, sub, inner.name));
            }
          }
        } catch {}
        continue;
      }

      walk(root, label, sub, depth + 1);
    }
  };

  for (const r of roots) walk(r.path, r.label ?? "", "", 0);
  return { dirs, skippedAutomations };
}
