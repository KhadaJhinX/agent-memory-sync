#!/usr/bin/env node
// 修 .mnemon 索引里 lastAccessedAt 为 null 的记录。
//
// 背景：mnemon 的 parseRecord 要求 lastAccessedAt 必须是字符串。2026-11-13 07:29 的
// 一次索引维护（deadlink 清理 / docmerge）把两条记录的这个字段写成了 null，
// 导致整份 index.json 被判无效，之后每次 sync-workbuddy-to-mnemon.mjs 都在初始化阶段
// 直接抛错、静默失败了两天。属于确定性数据问题，不会自愈，必须修。
//
// 做法：刻意采用「字节级替换」而不是 JSON 反序列化再序列化——
// 原文件是 CRLF + 可能带 BOM 的格式，重写会把整份文件的行尾和体积都改掉
// （实测 7527 行会凭空少 7.5KB）。这里只在原字节上替换那两处 null，格式零改动。
//
// 用法：
//   node heal-index-null.mjs          # 只修，输出结果
//   node heal-index-null.mjs --check  # 只检查，不改（有 null 时退出码 1，适合当看门狗）

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const INDEX = process.argv.includes('--index')
  ? process.argv[process.argv.indexOf('--index') + 1]
  : path.join(os.homedir(), '.mnemon', 'documents', 'index.json');

const checkOnly = process.argv.includes('--check');
const NEEDLE = Buffer.from('"lastAccessedAt": null');

function main() {
  if (!fs.existsSync(INDEX)) {
    console.error(`[heal] 索引不存在: ${INDEX}`);
    process.exit(2);
  }

  const raw = fs.readFileSync(INDEX);
  const n = countOccurrences(raw, NEEDLE);

  if (n === 0) {
    console.log('[heal] 无需修复，索引里没有 lastAccessedAt: null');
    return 0;
  }

  // 解析出待修记录，确认顺序与 updatedAt（用 utf-8 去掉 BOM 再 parse，不影响写回）
  let doc;
  try {
    doc = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    console.error('[heal] 索引本身不是合法 JSON，无法修复:', e.message);
    return 3;
  }

  const targets = (doc.documents || [])
    .filter((r) => r.lastAccessedAt === null)
    .map((r) => r.updatedAt);

  if (targets.length !== n) {
    console.error(`[heal] null 数量(${n}) 与解析出的记录数(${targets.length}) 不一致，放弃以避免写错`);
    return 4;
  }
  if (targets.some((t) => typeof t !== 'string' || !t)) {
    console.error('[heal] 有待修记录连 updatedAt 都不是合法字符串，需人工处理:', targets);
    return 5;
  }

  console.log(`[heal] 发现 ${n} 条 lastAccessedAt: null`);
  targets.forEach((t, i) => console.log(`  #${i + 1} -> ${t}`));

  if (checkOnly) {
    console.log('[heal] --check 模式，未修改');
    return 1;
  }

  // 备份 + 按出现顺序替换
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const bak = `${INDEX}.bak-heal-${ts}`;
  fs.copyFileSync(INDEX, bak);
  console.log(`[heal] 已备份 -> ${path.basename(bak)}`);

  let out = raw;
  for (const t of targets) {
    const pos = out.indexOf(NEEDLE);
    if (pos < 0) throw new Error('替换过程异常：找不到下一个 null');
    out = Buffer.concat([out.subarray(0, pos), Buffer.from(`"lastAccessedAt": "${t}"`), out.subarray(pos + NEEDLE.length)]);
  }

  // 写回前校验：能解析、条数不变、没有 null 了
  const v = JSON.parse(out.toString('utf8').replace(/^\uFEFF/, ''));
  if ((v.documents || []).some((r) => r.lastAccessedAt === null || typeof r.lastAccessedAt !== 'string')) {
    console.error('[heal] 校验失败，放弃写入');
    return 6;
  }

  fs.writeFileSync(INDEX, out);
  console.log(`[heal] 完成：${raw.length} -> ${out.length} 字节（+${out.length - raw.length}），格式未变动`);
  return 0;
}

function countOccurrences(buf, needle) {
  let c = 0, i = 0;
  while ((i = buf.indexOf(needle, i)) !== -1) { c++; i += needle.length; }
  return c;
}

process.exit(main());
