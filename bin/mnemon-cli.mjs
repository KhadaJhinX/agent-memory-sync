#!/usr/bin/env node
/**
 * mnemon CLI —— 不经 MCP 也能读写 DSH 记忆库。
 *
 * 为什么需要它：MCP 通道需要 WorkBuddy 界面「信任」后才加载，
 * 而本 CLI 直接调官方 source 工厂，任何时候都能用（人和 Agent 都能调）。
 *
 * 用法：
 *   node mnemon-cli.mjs status
 *   node mnemon-cli.mjs recall <关键词> [--target user|memory] [--limit 20]
 *   node mnemon-cli.mjs remember --target memory --action add --content "..." [--importance normal]
 *   node mnemon-cli.mjs remember --target memory --action remove --old "..."
 *   node mnemon-cli.mjs doc-search <关键词> [--limit 10]
 *   node mnemon-cli.mjs doc-read <id|标题关键词>
 *   node mnemon-cli.mjs doc-list
 *   node mnemon-cli.mjs sync            # WorkBuddy → mnemon 增量同步
 */

import { homedir } from "node:os";
import { join } from "node:path";

const ROOT = process.env.MNEMON_DATA_DIR || join(homedir(), ".mnemon");
const NM = process.env.DSH_NODE_MODULES || join(homedir(), ".dsh", "profiles", "desktop", "node_modules");
const SCOPE = { workspaceId: ROOT };
const toUrl = (p) => "file:///" + p.replace(/\\/g, "/");

// ---- 参数解析 ----
const argv = process.argv.slice(2);
const cmd = argv[0];
const flags = {};
const positional = [];
for (let i = 1; i < argv.length; i++) {
  if (argv[i].startsWith("--")) {
    const k = argv[i].slice(2);
    const v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    flags[k] = v;
  } else positional.push(argv[i]);
}

// ---- 载入官方 source ----
let docSource, rtSource;
async function load() {
  const docMod = await import(toUrl(join(NM, "dsh-mnemon-source-documents", "lib", "index.js")));
  const rtMod = await import(toUrl(join(NM, "dsh-mnemon-source-runtime", "lib", "index.js")));
  docSource = docMod.createDocumentsMemorySource({ dataDir: ROOT }).create({
    configuration: { dataDir: ROOT },
    sourceInstanceKey: "mnemon-cli-documents",
    sourceTypeId: "documents",
  });
  rtSource = rtMod.createRuntimeMemorySource({ dataDir: ROOT }).create({
    configuration: { dataDir: ROOT },
    sourceInstanceKey: "mnemon-cli-runtime",
    sourceTypeId: "runtime",
  });
}

const out = (o) => console.log(typeof o === "string" ? o : JSON.stringify(o, null, 2));

async function main() {
  await load();

  if (cmd === "status" || !cmd) {
    const rt = await rtSource.manage({ scope: SCOPE, mode: "read", operation: "snapshot", input: null });
    const ds = await docSource.manage({ scope: SCOPE, mode: "read", operation: "snapshot", input: null });
    const e = rt.value.entries ?? [];
    out({
      root: ROOT,
      runtime: {
        total: e.length,
        user: e.filter((x) => x.target === "user").length,
        memory: e.filter((x) => x.target === "memory").length,
      },
      documents: {
        activeCount: ds.value.activeCount,
        archivedCount: ds.value.archivedCount,
        activeBytes: ds.value.activeBytes,
        limitBytes: ds.value.limitBytes,
      },
    });
    return;
  }

  if (cmd === "recall") {
    const q = positional.join(" ");
    const rt = await rtSource.manage({ scope: SCOPE, mode: "read", operation: "snapshot", input: null });
    let entries = rt.value.entries ?? [];
    if (flags.target) entries = entries.filter((x) => x.target === flags.target);
    if (q) {
      const tokens = [];
      for (const seg of q.split(/(\p{Script=Han}+)/gu)) {
        if (/^\p{Script=Han}+$/u.test(seg)) {
          const ch = [...seg];
          if (ch.length <= 2) tokens.push(seg);
          else for (let i = 0; i < ch.length - 1; i++) tokens.push(ch[i] + ch[i + 1]);
          continue;
        }
        tokens.push(...(seg.match(/[\p{L}\p{N}_-]+/gu) ?? []).filter((t) => t.length >= 2));
      }
      const uniq = [...new Set(tokens)];
      const need = uniq.length < 4 ? 1 : Math.max(2, Math.ceil(uniq.length / 4));
      entries = entries
        .map((x) => ({ x, h: uniq.filter((t) => x.content.toLowerCase().includes(t.toLowerCase())).length }))
        .filter((r) => r.h >= need)
        .sort((a, b) => b.h - a.h)
        .map((r) => r.x);
    }
    const lim = Math.min(100, Number(flags.limit) || 20);
    const rows = entries.slice(0, lim);
    out(`命中 ${entries.length} 条（显示 ${rows.length}）\n`);
    for (const x of rows) out(`[${x.target}/${x.importance}] ${x.content}\n`);
    return;
  }

  if (cmd === "remember") {
    const input = { action: flags.action ?? "add", target: flags.target ?? "memory" };
    if (flags.content !== undefined) input.content = flags.content;
    if (flags.old !== undefined) input.oldText = flags.old;
    if (flags.importance !== undefined) input.importance = flags.importance;
    const res = await rtSource.manage({ scope: SCOPE, mode: "write", operation: "mutate", confirmed: true, input });
    out({ ok: true, revision: res.revision });
    return;
  }

  if (cmd === "doc-list") {
    const ds = await docSource.manage({ scope: SCOPE, mode: "read", operation: "snapshot", input: null });
    for (const d of ds.value.documents.filter((x) => x.status === "active")) {
      out(`${String(d.sizeBytes).padStart(7)}B  ${d.id}  ${d.title}`);
    }
    return;
  }

  if (cmd === "doc-search") {
    const q = positional.join(" ");
    const res = await docSource.manage({
      scope: SCOPE,
      mode: "read",
      operation: "search",
      input: { query: q, limit: Math.min(100, Number(flags.limit) || 10) },
    });
    out(`命中 ${res.value.total} 份\n`);
    for (const r of res.value.results) out(`  [${r.score}] ${r.id}\n        ${r.title}\n        ${r.description ?? ""}\n`);
    return;
  }

  if (cmd === "doc-read") {
    const key = positional.join(" ");
    const ds = await docSource.manage({ scope: SCOPE, mode: "read", operation: "snapshot", input: null });
    const doc = ds.value.documents.find((d) => d.id === key) ?? ds.value.documents.find((d) => d.title.includes(key));
    if (!doc) { out("未找到档案: " + key); process.exit(1); }
    const cur = await docSource.manage({ scope: SCOPE, mode: "read", operation: "document", input: { id: doc.id } });
    out(cur.value.content);
    return;
  }

  if (cmd === "sync") {
    await import(toUrl(join(homedir(), ".workbuddy", "mnemon-bridge", "sync-workbuddy-to-mnemon.mjs")));
    return;
  }

  out(`未知命令: ${cmd}\n可用: status | recall | remember | doc-list | doc-search | doc-read | sync`);
  process.exit(1);
}

main().catch((e) => {
  console.error("错误:", e.message);
  process.exit(1);
});
