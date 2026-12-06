#!/usr/bin/env node
/**
 * 本地记忆文件明文凭据清洗（一次性 / 可重复跑，幂等）
 *
 * 谁需要：sync-workbuddy-to-mnemon.mjs 只在「入库那一刻」脱敏，本地 .md 原件一直是明文。
 * 2026-11-18 递归补扫 _archive_sessions 后，历史日志里 60 处凭据类字符串被脱敏层拦下，
 * 但磁盘上仍是明文 —— 按「口令只允许存在 ~/.workbuddy 与服务器 conf/」的约定，这是缺陷。
 * 本脚本用与入库完全相同的 redact.mjs 规则把本地原件也洗一遍，保证两边不漂移。
 *
 * 用法：
 *   node clean-local-memory.mjs            # 只扫描报告（默认）
 *   node clean-local-memory.mjs --apply    # 真正改文件，改前备份到 backups/clean-local-<时间戳>/
 *   node clean-local-memory.mjs --show     # 打印每处替换的前后文，用于肉眼确认没误伤
 *
 * 安全：
 *   - 只替换命中片段，保留文件其余内容、行尾风格与末尾换行
 *   - 备份保留相对路径结构，含明文，确认无误后可自行删除
 */

import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync, statSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, dirname } from "node:path";
import { redact, PLACEHOLDER } from "../lib/redact.mjs";
import { collectMemoryDirs } from "../lib/memory-dirs.mjs";

const WB = join(homedir(), ".workbuddy");
const WSROOT = join(homedir(), "WorkBuddy");
const BRIDGE = join(WB, "mnemon-bridge");
const EXTRA_ROOTS = [join(WB, "mnemon-bridge")];

const APPLY = process.argv.includes("--apply");
const SHOW = process.argv.includes("--show");
const log = (...a) => process.stderr.write("[clean-local] " + a.join(" ") + "\n");

// ---------- 目标文件 ----------
const targets = [];

// 1) 所有记忆目录下的 .md（含 _archive_sessions 归档层）
const { dirs, skippedAutomations } = collectMemoryDirs([
  { path: WSROOT, label: "" },
  ...EXTRA_ROOTS.map((p) => ({ path: p, label: "mnemon-bridge" })),
]);
for (const { dir } of dirs) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    continue;
  }
  for (const f of names) {
    if (!f.endsWith(".md")) continue;
    const full = join(dir, f);
    try {
      if (statSync(full).isFile()) targets.push(full);
    } catch {}
  }
}

// 2) 用户级 MEMORY.md（sync 的 T1 来源，本地同样是明文）
if (existsSync(WB)) {
  for (const d of readdirSync(WB)) {
    if (!(d.includes("-personal") || d.includes("-team"))) continue;
    const p = join(WB, d, "MEMORY.md");
    if (existsSync(p)) targets.push(p);
  }
}

log(`扫描目标：${targets.length} 个文件（${dirs.length} 个记忆目录 + 用户级 MEMORY），跳过 automations 目录 ${skippedAutomations.length} 个`);

// ---------- 扫描 / 清洗 ----------
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const backupRoot = join(BRIDGE, "backups", `clean-local-${stamp}`);
const report = [];
let touched = 0;
let filesWithHits = 0;

for (const p of targets) {
  let raw;
  try {
    raw = readFileSync(p, "utf8");
  } catch (e) {
    log(`读取失败，跳过：${p} (${e.message})`);
    continue;
  }
  const r = redact(raw);
  const total = Object.values(r.hits).reduce((a, b) => a + b, 0);
  if (total === 0) continue;

  filesWithHits += 1;
  touched += total;
  const rel = relative(WSROOT, p).startsWith("..") ? relative(WB, p) : relative(WSROOT, p);
  log(`${APPLY ? "wash" : "would wash"}: ${rel}  ${JSON.stringify(r.hits)}`);

  if (SHOW) {
    let idx = r.text.indexOf(PLACEHOLDER);
    while (idx !== -1) {
      const from = Math.max(0, idx - 50);
      const to = Math.min(r.text.length, idx + PLACEHOLDER.length + 30);
      process.stderr.write(`  …${r.text.slice(from, to).replace(/\s*\n\s*/g, " ⏎ ")}…\n`);
      idx = r.text.indexOf(PLACEHOLDER, idx + PLACEHOLDER.length);
    }
  }

  report.push({ path: rel, hits: r.hits });
  if (!APPLY) continue;

  // 备份保留相对结构，再就地写回
  const bak = join(backupRoot, rel.replace(/[\\/]/g, "__"));
  mkdirSync(dirname(bak), { recursive: true });
  copyFileSync(p, bak);
  writeFileSync(p, r.text, "utf8");
}

// ---------- 复检 ----------
let residual = [];
if (APPLY) {
  for (const p of targets) {
    let raw;
    try {
      raw = readFileSync(p, "utf8");
    } catch {
      continue;
    }
    const r = redact(raw);
    if (Object.keys(r.hits).length) residual.push({ path: p, hits: r.hits });
  }
}

console.log(
  JSON.stringify(
    {
      apply: APPLY,
      scanned: targets.length,
      memoryDirs: dirs.length,
      filesWithHits,
      replacements: touched,
      backupDir: APPLY && filesWithHits ? backupRoot : null,
      residual,
      files: report,
    },
    null,
    2,
  ),
);
