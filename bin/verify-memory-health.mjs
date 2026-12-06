#!/usr/bin/env node
/**
 * 记忆系统健康检查（只读，不写库、不抢锁）
 *
 * 为什么不走 docs.manage：官方 withLock 每次读都会删一次 .index.lock，
 * 命令行沙箱的 safe-delete 守卫按「每轮 50 次」计数，扫 355 份文档必然撞阈值
 * （2026-11-18 实测：洗到第 2 份就 SAFE_DELETE_BULK_CONFIRM_REQUIRED 崩掉）。
 * 校验只需要「文件里还有没有明文」，直接读磁盘更快也更安全 —— 零副作用。
 *
 * 用法：
 *   node verify-memory-health.mjs          # 人类可读报告
 *   node verify-memory-health.mjs --json   # 机器可读
 *
 * 判定：任一 FAIL 项退出码 1。
 */

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { redact } from "../lib/redact.mjs";
import { collectMemoryDirs } from "../lib/memory-dirs.mjs";

const ROOT = process.env.MNEMON_DATA_DIR || join(homedir(), ".mnemon");
const DOCS = join(ROOT, "documents");
const IDX = join(DOCS, "index.json");
const WB = join(homedir(), ".workbuddy");
const WSROOT = join(homedir(), "WorkBuddy");
const DOC_LIMIT = 2 * 1024 * 1024;
const JSON_OUT = process.argv.includes("--json");

const checks = [];
const add = (id, name, ok, detail) => checks.push({ id, name, ok, detail });

// ---------- 1. 索引合法性 ----------
let records = [];
try {
  const raw = readFileSync(IDX, "utf8");
  const j = JSON.parse(raw);
  records = Array.isArray(j) ? j : j.records || j.documents || [];
  const badAccess = records.filter((r) => typeof r.lastAccessedAt !== "string");
  const badId = records.filter((r) => typeof r.id !== "string" || !r.id);
  const titles = new Map();
  for (const r of records) titles.set(r.title, (titles.get(r.title) ?? 0) + 1);
  const dupTitles = [...titles.entries()].filter(([, n]) => n > 1).map(([t, n]) => `${t}×${n}`);
  const missing = records.filter((r) => {
    const p = join(DOCS, "..", r.relativePath ?? "");
    return !existsSync(p);
  });

  add("index.parse", "index.json 可解析", true, `${records.length} 条`);
  add("index.lastAccessedAt", "lastAccessedAt 均为 string", badAccess.length === 0, badAccess.length ? `${badAccess.length} 条非法` : "0 条非法");
  add("index.id", "id 字段完整", badId.length === 0, badId.length ? `${badId.length} 条缺失` : "0 条缺失");
  add("index.dupTitle", "标题无重复", dupTitles.length === 0, dupTitles.length ? dupTitles.join("; ") : "0 组重复");
  add("index.files", "正文文件齐全", missing.length === 0, missing.length ? `${missing.length} 份缺文件` : `${records.length}/${records.length}`);
} catch (e) {
  add("index.parse", "index.json 可解析", false, e.message);
}

// ---------- 2. 文档残留明文凭据 ----------
let docHits = [];
let docResidual = 0;
let docBytes = 0;
for (const r of records) {
  const p = join(DOCS, "..", r.relativePath ?? "");
  let body = "";
  try {
    body = readFileSync(p, "utf8");
  } catch {
    continue;
  }
  docBytes += Buffer.byteLength(body, "utf8");
  const hitBody = redact(body);
  const hitDesc = redact(r.description ?? "");
  const n =
    Object.values(hitBody.hits).reduce((a, b) => a + b, 0) +
    Object.values(hitDesc.hits).reduce((a, b) => a + b, 0);
  if (n > 0) {
    docResidual += n;
    docHits.push({ title: r.title, hits: { content: hitBody.hits, description: hitDesc.hits } });
  }
}
add("docs.plaintext", "DSH 文档无明文凭据", docResidual === 0, docResidual ? `${docResidual} 处 / ${docHits.length} 份` : `0 处（扫描 ${records.length} 份 / ${(docBytes / 1048576).toFixed(2)} MB）`);

// ---------- 3. 本地记忆原件 ----------
const { dirs, skippedAutomations } = collectMemoryDirs([
  { path: WSROOT, label: "" },
  ...(existsSync(join(WB, "mnemon-bridge")) ? [{ path: join(WB, "mnemon-bridge"), label: "mnemon-bridge" }] : []),
]);
const buckets = new Map();
let localFiles = 0;
let localResidual = 0;
for (const { dir } of dirs) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    continue;
  }
  for (const f of names) {
    if (!f.endsWith(".md")) continue;
    const p = join(dir, f);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    localFiles += 1;
    const key = /^MEMORY/i.test(f) ? "memo" : (f.match(/^(\d{4})-(\d{2})-\d{2}\.md$/) || []).slice(1).join("-") || "other";
    buckets.set(key, (buckets.get(key) || 0) + st.size);
    let t = "";
    try {
      t = readFileSync(p, "utf8");
    } catch {
      continue;
    }
    localResidual += Object.values(redact(t).hits).reduce((a, b) => a + b, 0);
  }
}
add("local.dirs", "记忆目录可发现", dirs.length > 0, `${dirs.length} 个（跳过 automations ${skippedAutomations.length} 个）`);
add("local.plaintext", "本地记忆原件无明文凭据", localResidual === 0, localResidual ? `${localResidual} 处` : `0 处（扫描 ${localFiles} 个文件）`);
const over = [...buckets.entries()].filter(([, b]) => b > DOC_LIMIT);
add("local.bucketLimit", "单档不超 2 MB", over.length === 0, [...buckets.entries()].map(([k, b]) => `${k}:${(b / 1024).toFixed(0)}KB`).join(" "));

// ---------- 输出 ----------
const failed = checks.filter((c) => !c.ok);
const payload = {
  at: new Date().toISOString(),
  pass: failed.length === 0,
  records: records.length,
  localFiles,
  localBuckets: Object.fromEntries(buckets),
  residual: { docs: docHits, local: localResidual },
  checks,
};
if (JSON_OUT) {
  console.log(JSON.stringify(payload, null, 2));
} else {
  console.log(`记忆系统健康检查  ${payload.pass ? "✅ PASS" : "❌ FAIL"}   ${payload.at}`);
  for (const c of checks) console.log(`  ${c.ok ? "✓" : "✗"} ${c.name.padEnd(22, " ")} ${c.detail}`);
  if (docHits.length) {
    console.log("  残留明细：");
    for (const d of docHits) console.log(`    - ${d.title} ${JSON.stringify(d.hits)}`);
  }
}
process.exit(payload.pass ? 0 : 1);
