#!/usr/bin/env node
/**
 * WorkBuddy → mnemon 单向同步（反向补位）
 *
 * 历史素材已在 2026-10-22 用「解析 253 块 → 17 份档案」的方式全量重建。
 * 本脚本负责的是**增量**：WorkBuddy 之后新写的记忆，要能被 DSH 侧检索到。
 *
 * 产出三类「镜像档案」，每份都是全量替换（update），幂等：
 *   1. WorkBuddy 跨项目约定（User MEMORY 镜像）
 *   2. WorkBuddy 各工作区日志的**累积归档**，按月份分档（2026-09 / 2026-10 / …）
 *      —— 2026-11-08 改：原先是「最近 3 天」滚动窗口，窗口外的历史每次都被覆盖掉，
 *      导致 2026-10-23 之后的日志在 mnemon 侧整段缺失；现改为按月累积，缺的月份自动补齐。
 *   3. 归档索引（原「近期记忆流水」档位复用为索引，避免留下过期正文）
 *
 * 任一份内容 hash 未变则跳过写入，避免无意义 revision 增长。
 */

import { readFileSync, readdirSync, existsSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import { createHash } from "node:crypto";
import { redact, PLACEHOLDER } from "../lib/redact.mjs";
import { collectMemoryDirs } from "../lib/memory-dirs.mjs";

// ---------- 凭据拦截（2026-11-17 晚定稿）----------
// 规则只匹配「像口令/密钥」的东西（password=… / token=… / sk-… / 私钥块），不是无差别清洗，
// 目的是「记忆里不存秘密」，秘密只留在 conf/ 与本机/云端硬盘。
// 默认开启；临时要原文入库可 WB_SYNC_REDACT=0。
const DO_REDACT = process.env.WB_SYNC_REDACT !== "0";
const REDACT_NOTE = DO_REDACT
  ? `口令/密钥类内容已在同步时脱敏为 ${PLACEHOLDER}，原文见 ~/.workbuddy。`
  : "本档为原文镜像，未做脱敏（用户 2026-11-17 明确要求）。";
function applyRedact(text) {
  if (!DO_REDACT) return { text, hits: {} };
  return redact(text);
}

const ROOT = process.env.MNEMON_DATA_DIR || join(homedir(), ".mnemon");
const NM = join(homedir(), ".dsh", "profiles", "desktop", "node_modules");
const WB = join(homedir(), ".workbuddy");
const WSROOT = join(homedir(), "WorkBuddy");
// 2026-11-18 增：记忆目录不止在 ~/WorkBuddy/<ws>，也在 ~/.workbuddy/<ws>（本例是 mnemon-bridge
// 自己，它的 daily log 与 automation memory 一直没入库）。这里列出额外根，标签取目录名。
const EXTRA_ROOTS = [join(WB, "mnemon-bridge")];
const SCOPE = { workspaceId: ROOT };
// 单档护栏：mnemon 的 documents 单档上限 2 MB，超过就报警（不自动拆分，避免静默丢内容）
const DOC_LIMIT = 2 * 1024 * 1024;

// sourcePaths 必须是相对 workspace 根（~/.mnemon）的路径，绝对路径会被官方拒绝。
// 用 ../ 也不行（会被判 startsWith("..")），所以这里统一让源路径留空，
// 真实出处写在正文的「来源」小节里。
const relSources = () => [];
const log = (...a) => process.stderr.write("[wb-sync] " + a.join(" ") + "\n");
const toUrl = (p) => "file:///" + p.replace(/\\/g, "/");
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");

const docMod = await import(toUrl(join(NM, "dsh-mnemon-source-documents", "lib", "index.js")));
const docs = docMod.createDocumentsMemorySource({ dataDir: ROOT }).create({
  configuration: { dataDir: ROOT },
  sourceInstanceKey: "wb-sync-documents",
  sourceTypeId: "documents",
});

// ---------- 脱敏 ----------
// 规则与两轮清洗逻辑已抽到 ./redact.mjs，与「清洗存量档案」共用同一套，
// 避免两边规则漂移导致同一条口令在一个档案里被替换、在另一个里漏网。

// ---------- 采集 ----------

function findUserMemory() {
  if (!existsSync(WB)) return [];
  const files = readdirSync(WB)
    .filter((d) => d.includes("-personal") || d.includes("-team"))
    .map((d) => join(WB, d, "MEMORY.md"))
    .filter((p) => existsSync(p));
  // ~/.workbuddy/memory/<uid>_memory.md 是「服务端画像」的本地缓存，和
  // *-personal/MEMORY.md 是两层记忆，内容重叠但代际不同。
  // 2026-10-22 实测：它停在 2026-10-14（Version 10，13.7KB），比现行
  // MEMORY.md（34.3KB，538 行）旧 8 天。一起采进同一份档案会让新旧两版
  // 记忆互相矛盾，档案还白涨 13.7KB。所以只在没有现行档时兜底。
  if (files.length === 0) {
    const perUserDir = join(WB, "memory");
    if (existsSync(perUserDir)) {
      for (const f of readdirSync(perUserDir)) {
        if (!f.endsWith(".md")) continue;
        files.push(join(perUserDir, f));
      }
    }
  }
  return files;
}

function collectUserMemory() {
  const files = findUserMemory();
  if (files.length === 0) return { content: "", files: [], redactions: {} };
  const parts = files.map((p) => {
    const raw = readFileSync(p, "utf8").trim();
    return `## 来源：${p}\n\n${raw}`;
  });
  const r = applyRedact(parts.join("\n\n---\n\n"));
  return { content: r.text, files, redactions: r.hits };
}

// 分卷：2026-11-19 用户级 MEMORY.md 拆成「核心 + 4 卷」后，卷里的细节也必须镜像进 DSH，
// 否则 DSH 侧只剩 4.5 KB 核心、67 KB 历史细节凭空消失。
function collectVolumes() {
  if (!existsSync(WB)) return { content: "", files: [] };
  const files = readdirSync(WB)
    .filter((d) => d.includes("-personal") || d.includes("-team"))
    .flatMap((d) => {
      const dir = join(WB, d);
      return readdirSync(dir)
        .filter((f) => /^MEMORY-.*\.md$/.test(f))
        .sort()
        .map((f) => join(dir, f));
    })
    .filter((p) => existsSync(p));
  if (files.length === 0) return { content: "", files: [] };
  const parts = files.map((p) => {
    const raw = readFileSync(p, "utf8").trim();
    return `## 来源：${basename(p)}\n\n${raw}`;
  });
  const r = applyRedact(parts.join("\n\n---\n\n"));
  return { content: r.text, files, redactions: r.hits };
}

// 累积归档：扫全部工作区，按「日志文件名里的年月」分档（不是 mtime —— 记忆文件可能被
// 跨天补写，按 mtime 归月会把 10 月的内容错放到 11 月档）。工作区长期备忘 MEMORY*.md 单独成档。
function bucketOf(file) {
  if (/^MEMORY/i.test(file)) return "memo";
  const m = file.match(/^(\d{4})-(\d{2})-\d{2}\.md$/);
  return m ? `${m[1]}-${m[2]}` : "other";
}

// 递归发现所有 `<父>/.workbuddy/memory` 目录。实现已抽到 ./memory-dirs.mjs ——
// 清洗脚本必须用同一口径，否则会把「哪些目录算记忆」的 bug 埋两份。
// 2026-11-18 改：原先只读 WSROOT 的直接子目录，一旦会话目录被移进 _archive_sessions/
// （或出现 <ws>/<子项目>/.workbuddy/memory 这种嵌套），整批文件会被静默漏扫 ——
// 11-18 那次 111 文件掉到 45 文件就是这么发生的。

function collectArchives() {
  const roots = [{ path: WSROOT, label: "" }, ...EXTRA_ROOTS.map((p) => ({ path: p, label: basename(p) }))];
  const { dirs, skippedAutomations } = collectMemoryDirs(roots);
  if (dirs.length === 0) return new Map();
  const buckets = new Map();
  for (const { ws, dir: memDir } of dirs) {
    let files;
    try {
      files = readdirSync(memDir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith(".md")) continue;
      const full = join(memDir, f);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      const key = bucketOf(f);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push({ path: full, ws, file: f, mtime: st.mtimeMs, size: st.size });
    }
  }
  // 每档内按 (工作区, 文件名) 排序，保证多次运行的正文顺序稳定 → hash 稳定 → 可幂等跳过
  const out = new Map();
  for (const [key, arr] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    arr.sort((a, b) => (a.ws + "/" + a.file).localeCompare(b.ws + "/" + b.file));
    const parts = arr.map((x) => {
      const raw = readFileSync(x.path, "utf8").trim();
      return `## ${x.ws} / ${x.file}\n\n<!-- mtime ${new Date(x.mtime).toISOString()} · ${x.size} B -->\n\n${raw}`;
    });
    const r = applyRedact(parts.join("\n\n---\n\n"));
    out.set(key, { content: r.text, files: arr.map((x) => x.path), redactions: r.hits, count: arr.length });
  }
  out.meta = { memDirs: dirs.length, skippedAutomations: skippedAutomations.length };
  return out;
}

// 覆盖漂移检测：与上一次 last-sync.json 对比各档文件数**与正文字节数**。
// 这是 11-18 静默掉档的直接防护 —— 覆盖缩水必须报警，而不是悄悄写下更小的镜像。
//
// 2026-11-19 补字节维度：只比文件数会漏一种情况 —— 文件还在、但某个文件被截断/清空，
// 文件数持平却少了几十 KB，旧逻辑不响。所以任一条命中即告警：
//   a) 整档缺席
//   b) 文件数下降
//   c) 正文字节跌幅 > BYTE_DROP_PCT（默认 40%）
const BYTE_DROP_PCT = Number(process.env.WB_SYNC_BYTE_DROP_PCT ?? 40);
function detectCoverageDrop(archives) {
  let prev = null;
  try {
    prev = JSON.parse(readFileSync(join(homedir(), ".workbuddy", "mnemon-bridge", "last-sync.json"), "utf8"));
  } catch {
    return [];
  }
  if (!prev || !prev.archives) return [];
  const warns = [];
  for (const [k, v] of Object.entries(prev.archives)) {
    if (typeof v.files !== "number") continue;
    const cur = archives.get(k);
    if (!cur) {
      warns.push(`⚠️ bucket ${k} 本次整档缺席（上次 ${v.files} 文件 / ${v.bytes} B）`);
      continue;
    }
    if (cur.count < v.files) {
      warns.push(`⚠️ bucket ${k} 文件数下降 ${v.files} → ${cur.count}`);
    }
    // 字节维度：只在「上次有量、本次明显缩水」时报，且要求跌幅绝对值也有意义（>32 KB），
    // 避免个位数 KB 的正常波动（日志被精简、注释调整）天天告警。
    const prevBytes = typeof v.bytes === "number" ? v.bytes : null;
    const curBytes = Buffer.byteLength(cur.content, "utf8");
    if (prevBytes && prevBytes > 0) {
      const dropPct = ((prevBytes - curBytes) / prevBytes) * 100;
      if (dropPct > BYTE_DROP_PCT && prevBytes - curBytes > 32 * 1024) {
        warns.push(
          `⚠️ bucket ${k} 正文大跌 ${prevBytes} B → ${curBytes} B（-${dropPct.toFixed(1)}%，阈值 ${BYTE_DROP_PCT}%）`,
        );
      }
    }
  }
  return warns;
}

// ---------- 写入 ----------

async function upsertByTitle(title, description, content, sourcePaths) {
  const snap = await docs.manage({ scope: SCOPE, mode: "read", operation: "snapshot", input: null });
  const existing = (snap.value.documents ?? []).find((d) => d.title === title);
  // 注意：record.contentHash 是「渲染后全文（含 YAML 头）」的 hash，
  // 与正文 hash 永不相等，不能直接比。要比就比读回来的 content。
  const hash = sha(content.trim());

  if (existing) {
    const cur = await docs.manage({ scope: SCOPE, mode: "read", operation: "document", input: { id: existing.id } });
    if (sha((cur.value?.content ?? "").trim()) === hash) {
      log(`skip (unchanged): ${title}`);
      return { action: "unchanged", id: existing.id, sizeBytes: existing.sizeBytes };
    }
    const res = await docs.mutate({
      view: { id: "wb-sync-view", scope: SCOPE },
      offer: { id: "wb-sync-offer", sourceActionId: "manage" },
      input: { action: "update", id: existing.id, description, content },
      grant: { value: { documentIds: [existing.id] } },
    });
    log(`updated: ${title} (${Buffer.byteLength(content, "utf8")} B)`);
    return { action: "updated", id: existing.id, sizeBytes: Buffer.byteLength(content, "utf8"), revision: res.revision };
  }

  const res = await docs.mutate({
    view: { id: "wb-sync-view", scope: SCOPE },
    offer: { id: "wb-sync-offer", sourceActionId: "create" },
    // create action 的入参白名单只有 title/description/content/sourcePaths/sessionIds，不能带 action 字段
    input: { title, description, content },
    grant: { value: { documentIds: [] } },
  });
  log(`created: ${title} (${Buffer.byteLength(content, "utf8")} B)`);
  return { action: "created", id: res.details?.document?.id, sizeBytes: Buffer.byteLength(content, "utf8"), revision: res.revision };
}

// ---------- 主流程 ----------

const user = collectUserMemory();
const volumes = collectVolumes();
const archives = collectArchives();

const T1 = "WorkBuddy 跨项目约定（User MEMORY 镜像）";
const T2 = "WorkBuddy 近期记忆流水（最近 3 天工作区日志）"; // 旧档位，现改为归档索引
const titleOf = (key) =>
  key === "memo"
    ? "WorkBuddy 各工作区长期备忘（MEMORY.md 归档）"
    : `WorkBuddy 工作区日志归档 ${key}`;

log(`redacted: user=${JSON.stringify(user.redactions)} buckets=${archives.size}`);
for (const [k, v] of archives) log(`  bucket ${k}: ${v.count} files, ${Buffer.byteLength(v.content, "utf8")} B`);

// 覆盖面体检：目录数 / 文件总数 / 与上次相比是否掉档。
const coverageWarns = detectCoverageDrop(archives);
const totalFiles = [...archives.values()].reduce((n, v) => n + v.count, 0);
const coverage = {
  memDirs: archives.meta?.memDirs ?? 0,
  skippedAutomations: archives.meta?.skippedAutomations ?? 0,
  totalFiles,
  warnings: coverageWarns,
};
log(`coverage: ${coverage.memDirs} memory dirs, ${totalFiles} files, skipped automations dirs=${coverage.skippedAutomations}`);
for (const w of coverageWarns) log(w);

// --dry-run：只采集 + 脱敏并报告体积，不写库。用于上线前核对与排查。
if (process.argv.includes("--dry-run")) {
  const bytes = (s) => Buffer.byteLength(s, "utf8");
  for (const f of user.files) log(`  user source: ${f}`);
  // WB_SYNC_DUMP=<目录> 时把脱敏后的正文落盘，便于人工核对有没有误吃。
  if (process.env.WB_SYNC_DUMP) {
    writeFileSync(join(process.env.WB_SYNC_DUMP, "T1.md"), user.content);
    for (const [k, v] of archives) writeFileSync(join(process.env.WB_SYNC_DUMP, `A-${k}.md`), v.content);
    log(`dumped to ${process.env.WB_SYNC_DUMP}`);
  }
  console.log(
    JSON.stringify(
      {
        dryRun: true,
        user: { files: user.files, bytes: bytes(user.content), redactions: user.redactions },
        archives: [...archives.entries()].map(([k, v]) => ({
          key: k,
          files: v.count,
          bytes: bytes(v.content),
          redactions: v.redactions,
        })),
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

const r1 = user.content
  ? await upsertByTitle(
      T1,
      "WorkBuddy 用户级 MEMORY.md 的实时镜像：跨项目命名约定、环境事实、编码与运维规矩。由 WorkBuddy 侧同步。",
      `# ${T1}\n\n> 自动同步，请勿手工编辑。来源：${user.files.length} 个用户级 MEMORY.md。\n> ${REDACT_NOTE}\n\n${user.content}\n`,
      user.files,
    )
  : { action: "skipped", reason: "no user memory found" };

const T3 = "WorkBuddy 用户记忆分卷（环境/项目/拓扑/运维 全量细节）";

const rv = volumes.content
  ? await upsertByTitle(
      T3,
      `WorkBuddy 用户级 MEMORY.md 拆分出的 ${volumes.files.length} 份分卷全文镜像：本机环境、项目与部署、环境拓扑与历史服务器、记忆系统与运维。自动同步，勿手工编辑。`,
      `# ${T3}\n\n> 自动同步，请勿手工编辑。来源：${volumes.files.map((p) => basename(p)).join("、")}。\n> ${REDACT_NOTE}\n\n${volumes.content}\n`,
      volumes.files,
    )
  : { action: "skipped", reason: "no volume files found" };

// ---- 累积归档（按月一档）----
const perBucket = {};
const indexLines = [];
for (const [key, v] of archives) {
  const bytes = Buffer.byteLength(v.content, "utf8");
  if (bytes > DOC_LIMIT) log(`⚠️ bucket ${key} 超过单档上限 ${DOC_LIMIT}B，需拆分：${bytes}B`);
  const title = titleOf(key);
  const r = await upsertByTitle(
    title,
    `WorkBuddy 各工作区 .workbuddy/memory 日志的累积归档（${key}）：${v.count} 个文件。自动同步，勿手工编辑。`,
    `# ${title}\n\n> 自动同步，勿手工编辑。本档含 ${v.count} 个日志文件，合计 ${bytes} B。\n> ${REDACT_NOTE}\n\n${v.content}\n`,
    v.files,
  );
  perBucket[key] = { ...r, files: v.count, bytes };
  // 索引正文保持「只由事实决定」——不带 action 标注，否则每次运行都会多一次无意义 revision
  indexLines.push(`- ${key}：${v.count} 个文件 / ${(bytes / 1024).toFixed(1)} KB → 《${title}》`);
}

// ---- 索引（复用旧「近期流水」档位，避免它一直留着 3 天窗口的过期正文）----
const T2_BODY = `# ${T2}（已改为归档索引）\n\n> 2026-11-08 起，本档不再承载正文：原先只滚动最近 3 天，窗口外的历史每次都被覆盖，导致 mnemon 侧缺档。\n> 现在按「月份一档」累积归档，正文见下列各档。\n\n## 归档清单\n\n${indexLines.join("\n")}\n\n## 用户级约定\n\n- 《${T1}》（常驻核心）\n- 《${T3}》（分卷全量）\n`;
const r2 = await upsertByTitle(
  T2,
  "WorkBuddy→mnemon 同步的归档索引：指向按月累积的各档日志与用户级约定镜像。",
  T2_BODY,
  [],
);

const after = await docs.manage({ scope: SCOPE, mode: "read", operation: "snapshot", input: null });
writeFileSync(
  join(homedir(), ".workbuddy", "mnemon-bridge", "last-sync.json"),
  JSON.stringify(
    { at: new Date().toISOString(), user: r1, volumes: rv, index: r2, archives: perBucket, redactions: { user: user.redactions, volumes: volumes.redactions ?? {} }, coverage, activeCount: after.value.activeCount },
    null,
    2,
  ),
);

console.log(JSON.stringify({ user: r1, volumes: rv, index: r2, archives: perBucket, documents: { activeCount: after.value.activeCount, activeBytes: after.value.activeBytes, limitBytes: after.value.limitBytes } }, null, 2));
