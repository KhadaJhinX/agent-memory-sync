#!/usr/bin/env node
/**
 * 存量档案口令清洗（一次性 / 可重复跑，幂等）
 *
 * 背景：sync 脚本只管它自己写的那两份镜像档案（T1 / T2）。但 DSH 侧还会从会话
 * 历史自建档案（例如 docker-403-ecomops-hub、token-hub-kj-new-api），那些档案
 * 的正文和 description 里带着服务器口令明文，recall 时会随 prompt 发往模型服务。
 * 本脚本用与 sync 完全相同的 redact.mjs 规则把它们也洗一遍。
 *
 * 用法：
 *   node redact-docs.mjs            # 只扫描报告，不写库（默认）
 *   node redact-docs.mjs --apply    # 真正写库，写前自动备份到 backups/
 *   node redact-docs.mjs --apply --only=<id前缀或标题片段>
 *
 * 安全：--apply 会把「原始正文 + 描述」完整落盘到 backups/redact-<时间戳>/ 下的
 * JSON（含明文），确认无误后可自行删除该目录。
 */

import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { redact, PLACEHOLDER } from "./redact.mjs";
import { withLockRetry } from "./lock-retry.mjs";

const ROOT = process.env.MNEMON_DATA_DIR || join(homedir(), ".mnemon");
const NM = join(homedir(), ".dsh", "profiles", "desktop", "node_modules");
const BRIDGE = join(homedir(), ".workbuddy", "mnemon-bridge");
const SCOPE = { workspaceId: ROOT };
const log = (...a) => process.stderr.write("[redact-docs] " + a.join(" ") + "\n");
const toUrl = (p) => "file:///" + p.replace(/\\/g, "/");
const retryOpts = { onRetry: log };
const withRetry = (label, fn) => withLockRetry(label, fn, retryOpts);

const APPLY = process.argv.includes("--apply");
const SHOW = process.argv.includes("--show");
const ONLY = (process.argv.find((a) => a.startsWith("--only=")) ?? "").slice(7);

const docMod = await import(toUrl(join(NM, "dsh-mnemon-source-documents", "lib", "index.js")));
const docs = docMod.createDocumentsMemorySource({ dataDir: ROOT }).create({
  configuration: { dataDir: ROOT },
  sourceInstanceKey: "wb-sync-documents",
  sourceTypeId: "documents",
});

const snap = await withRetry("snapshot", () =>
  docs.manage({ scope: SCOPE, mode: "read", operation: "snapshot", input: null }),
);
const all = snap.value.documents ?? [];
const picked = ONLY
  ? all.filter((d) => d.id.startsWith(ONLY) || (d.title ?? "").includes(ONLY))
  : all;

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const backupDir = join(BRIDGE, "backups", `redact-${stamp}`);
let touched = 0;
const report = [];

for (const d of picked) {
  const cur = await withRetry(`read ${d.title}`, () =>
    docs.manage({ scope: SCOPE, mode: "read", operation: "document", input: { id: d.id } }),
  );
  const content = cur.value?.content ?? "";
  const description = cur.value?.description ?? "";

  const c = redact(content);
  const de = redact(description);
  const changed = c.text !== content || de.text !== description;
  const hits = { content: c.hits, description: de.hits };
  const total = Object.values(c.hits).reduce((a, b) => a + b, 0) + Object.values(de.hits).reduce((a, b) => a + b, 0);

  report.push({ id: d.id, title: d.title, sizeBytes: d.sizeBytes, changed, hits });
  if (!changed) continue;
  touched += 1;
  log(`${APPLY ? "wash" : "would wash"}: ${d.title}  content=${JSON.stringify(c.hits)} desc=${JSON.stringify(de.hits)}`);

  // --show：把每处替换的前后文打出来，用来肉眼确认没有误伤正常中文
  if (SHOW) {
    for (const [label, text] of [["正文", c.text], ["描述", de.text]]) {
      let idx = text.indexOf(PLACEHOLDER);
      while (idx !== -1) {
        const from = Math.max(0, idx - 60);
        const to = Math.min(text.length, idx + PLACEHOLDER.length + 60);
        const snippet = text.slice(from, to).replace(/\s*\n\s*/g, " ⏎ ");
        process.stderr.write(`  [${label}] …${snippet}…\n`);
        idx = text.indexOf(PLACEHOLDER, idx + PLACEHOLDER.length);
      }
    }
  }

  if (!APPLY) continue;

  // 先备份再写，备份内容含明文，只在本地
  if (!existsSync(backupDir)) mkdirSync(backupDir, { recursive: true });
  writeFileSync(
    join(backupDir, `${d.id}.json`),
    JSON.stringify({ id: d.id, title: d.title, description, content }, null, 2),
    "utf8",
  );

  await withRetry(`write ${d.title}`, () =>
    docs.mutate({
      view: { id: "wb-sync-view", scope: SCOPE },
      offer: { id: "wb-sync-offer", sourceActionId: "manage" },
      input: { action: "update", id: d.id, description: de.text, content: c.text },
      grant: { value: { documentIds: [d.id] } },
    }),
  );
}

// 复检：写完后把全库再扫一遍，确认残留为 0
const after = await withRetry("snapshot(after)", () =>
  docs.manage({ scope: SCOPE, mode: "read", operation: "snapshot", input: null }),
);
const residual = [];
for (const d of after.value.documents ?? []) {
  const cur = await withRetry(`verify ${d.title}`, () =>
    docs.manage({ scope: SCOPE, mode: "read", operation: "document", input: { id: d.id } }),
  );
  const r = redact((cur.value?.content ?? "") + "\n" + (cur.value?.description ?? ""));
  if (Object.keys(r.hits).length) residual.push({ id: d.id, title: d.title, hits: r.hits });
}

console.log(
  JSON.stringify(
    {
      apply: APPLY,
      scanned: picked.length,
      wouldChange: touched,
      backupDir: APPLY && touched ? backupDir : null,
      residual,
      docs: report.filter((r) => r.changed),
    },
    null,
    2,
  ),
);
