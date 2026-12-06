#!/usr/bin/env node
/**
 * mnemon ↔ WorkBuddy MCP bridge
 *
 * 直接复用 dsh-mnemon 官方 source 工厂（runtime / documents），
 * 因此锁协议、投影重建、容量校验、内容哈希全部由官方代码负责，
 * 不手写文件格式，避免格式漂移。
 *
 * stdout 只能输出 JSON-RPC；所有日志走 stderr。
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const ROOT = process.env.MNEMON_DATA_DIR || join(homedir(), ".mnemon");
const NM = process.env.DSH_NODE_MODULES || join(homedir(), ".dsh", "profiles", "desktop", "node_modules");
const SCOPE = { workspaceId: ROOT };

const log = (...a) => process.stderr.write("[mnemon-bridge] " + a.join(" ") + "\n");
const toUrl = (p) => "file:///" + p.replace(/\\/g, "/");

let rtSource;
let docSource;

async function sources() {
  if (rtSource && docSource) return { rtSource, docSource };
  const rtMod = await import(toUrl(join(NM, "dsh-mnemon-source-runtime", "lib", "index.js")));
  const docMod = await import(toUrl(join(NM, "dsh-mnemon-source-documents", "lib", "index.js")));
  rtSource = rtMod.createRuntimeMemorySource({ dataDir: ROOT }).create({
    configuration: { dataDir: ROOT },
    sourceInstanceKey: "mnemon-bridge-runtime",
    sourceTypeId: "runtime",
  });
  docSource = docMod.createDocumentsMemorySource({ dataDir: ROOT }).create({
    configuration: { dataDir: ROOT },
    sourceInstanceKey: "mnemon-bridge-documents",
    sourceTypeId: "documents",
  });
  log("sources ready, root=" + ROOT);
  return { rtSource, docSource };
}

const text = (s) => ({ type: "text", text: typeof s === "string" ? s : JSON.stringify(s, null, 2) });

// ---------------- tool implementations ----------------

async function toolStatus() {
  const { rtSource, docSource } = await sources();
  const rt = await rtSource.manage({ scope: SCOPE, mode: "read", operation: "snapshot", input: null });
  const ds = await docSource.manage({ scope: SCOPE, mode: "read", operation: "snapshot", input: null });
  const entries = rt.value.entries ?? [];
  const byTarget = (t) => entries.filter((e) => e.target === t);
  const docs = (ds.value.documents ?? []).map((d) => ({
    id: d.id,
    title: d.title,
    description: d.description,
    status: d.status,
    revision: d.revision,
    sizeBytes: d.sizeBytes,
  }));
  return text({
    root: ROOT,
    runtime: {
      revision: rt.value.revision,
      total: entries.length,
      userEntries: byTarget("user").length,
      memoryEntries: byTarget("memory").length,
      targets: rt.value.targets,
    },
    documents: {
      revision: ds.value.revision,
      activeCount: ds.value.activeCount,
      archivedCount: ds.value.archivedCount,
      activeBytes: ds.value.activeBytes,
      limitBytes: ds.value.limitBytes,
      items: docs,
    },
  });
}

async function toolRecall({ query, target, limit = 30 }) {
  const { rtSource } = await sources();
  const rt = await rtSource.manage({ scope: SCOPE, mode: "read", operation: "snapshot", input: null });
  let entries = rt.value.entries ?? [];
  if (target) entries = entries.filter((e) => e.target === target);
  if (query) {
    const q = String(query).trim();
    // 与官方 lexicalSearchTokens 一致的检索策略：英文按词，中文按 bigram
    const tokens = [];
    for (const seg of q.split(/(\p{Script=Han}+)/gu)) {
      if (/^\p{Script=Han}+$/u.test(seg)) {
        const chars = [...seg];
        if (chars.length <= 2) tokens.push(seg);
        else for (let i = 0; i < chars.length - 1; i++) tokens.push(chars[i] + chars[i + 1]);
        continue;
      }
      tokens.push(...(seg.match(/[\p{L}\p{N}_-]+/gu) ?? []).filter((t) => t.length >= 2));
    }
    const uniq = [...new Set(tokens)];
    const need = uniq.length < 4 ? 1 : Math.max(2, Math.ceil(uniq.length / 4));
    entries = entries
      .map((e) => ({
        entry: e,
        hits: uniq.filter((t) => e.content.toLowerCase().includes(t.toLowerCase())).length,
      }))
      .filter((x) => x.hits >= need)
      .sort((a, b) => b.hits - a.hits)
      .map((x) => x.entry);
  }
  entries = entries.slice(0, Math.min(100, Math.max(1, Number(limit) || 30)));
  return text({
    matched: entries.length,
    query: query ?? null,
    target: target ?? null,
    entries: entries.map((e) => ({
      target: e.target,
      importance: e.importance,
      created_at: e.created_at,
      updated_at: e.updated_at,
      content: e.content,
    })),
  });
}

async function toolRemember({ action, target, content, old_text, importance }) {
  const { rtSource } = await sources();
  const input = { action, target };
  if (content !== undefined) input.content = content;
  if (old_text !== undefined) input.oldText = old_text;
  if (importance !== undefined) input.importance = importance;
  const res = await rtSource.manage({
    scope: SCOPE,
    mode: "write",
    operation: "mutate",
    confirmed: true,
    input,
  });
  return text({ ok: true, revision: res.revision, result: res.value });
}

async function toolDocumentSearch({ query, limit = 20, include_archived = false }) {
  const { docSource } = await sources();
  const res = await docSource.manage({
    scope: SCOPE,
    mode: "read",
    operation: "search",
    input: { query, limit: Math.min(100, Math.max(1, Number(limit) || 20)), includeArchived: !!include_archived },
  });
  return text({
    query: res.value.query,
    total: res.value.total,
    results: (res.value.results ?? []).map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      status: r.status,
      sizeBytes: r.sizeBytes,
      score: r.score,
      excerpt: r.excerpt,
    })),
  });
}

async function toolDocumentRead({ id, title }) {
  const { docSource } = await sources();
  let docId = id;
  if (!docId && title) {
    const snap = await docSource.manage({ scope: SCOPE, mode: "read", operation: "snapshot", input: null });
    const found = (snap.value.documents ?? []).find((d) => d.title.includes(title));
    if (!found) return text({ ok: false, error: "no document matched title: " + title });
    docId = found.id;
  }
  if (!docId) return text({ ok: false, error: "id or title required" });
  const res = await docSource.manage({ scope: SCOPE, mode: "read", operation: "document", input: { id: docId } });
  if (!res.value) return text({ ok: false, error: "document not found: " + docId });
  return text({
    id: res.value.id,
    title: res.value.title,
    description: res.value.description,
    status: res.value.status,
    revision: res.value.revision,
    sizeBytes: res.value.sizeBytes,
    content: res.value.content,
  });
}

async function toolDocumentWrite({ action, id, title, description, content, source_paths, session_ids }) {
  const { docSource } = await sources();
  // 入参一律按白名单重建并剔除 undefined：官方 create 用 Object.keys 严格判非法字段，
  // 多一个 undefined 键就会整条拒绝。
  const payload = {};
  for (const [k, v] of Object.entries({ title, description, content, sourcePaths: source_paths, sessionIds: session_ids })) {
    if (v !== undefined) payload[k] = v;
  }

  const isCreate = action === "create";
  if (!isCreate) {
    if (!id) return text({ ok: false, error: "update requires id" });
    payload.action = "update";
    payload.id = id;
  }
  const res = await docSource.mutate({
    view: { id: "mnemon-bridge-view", scope: SCOPE },
    offer: { id: "mnemon-bridge-offer", sourceActionId: isCreate ? "create" : "manage" },
    input: payload,
    grant: { value: { documentIds: isCreate ? [] : [id] } },
  });
  return text({ ok: true, revision: res.revision, details: res.details });
}

async function toolDocumentArchive({ id, summary, document_revision }) {
  const { docSource } = await sources();
  const snap = await docSource.manage({ scope: SCOPE, mode: "read", operation: "snapshot", input: null });
  const doc = (snap.value.documents ?? []).find((d) => d.id === id);
  if (!doc) return text({ ok: false, error: "document not found: " + id });
  const res = await docSource.manage({
    scope: SCOPE,
    mode: "write",
    operation: "archive",
    confirmed: true,
    input: {
      id,
      documentRevision: document_revision ?? doc.revision,
      summary: summary ?? "Archived via WorkBuddy bridge.",
    },
  });
  return text({ ok: true, revision: res.revision, value: res.value });
}

// ---------------- MCP wiring ----------------

const TOOLS = [
  {
    name: "mnemon_status",
    description: "查看 mnemon 记忆库总览：运行时记忆条目数（user/memory）、项目档案份数与占用字节。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "mnemon_recall",
    description:
      "检索 mnemon 运行时记忆（常驻热记忆）。支持中文 bigram 与英文词混合检索，遵循官方 lexicalRequiredMatchCount 判据。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索词，可留空表示列出全部" },
        target: { type: "string", enum: ["user", "memory"], description: "限定画像(user)或事实(memory)" },
        limit: { type: "number", description: "最多返回条数，默认 30" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mnemon_remember",
    description:
      "写入 / 替换 / 删除 mnemon 运行时记忆。注意：条目会被折叠为单行，必须自包含；单条上限 8192 字节；不得包含分段符。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "replace", "remove"] },
        target: { type: "string", enum: ["user", "memory"], description: "user=用户画像/偏好，memory=环境事实/铁律" },
        content: { type: "string", description: "条目内容，add/replace 必填" },
        old_text: { type: "string", description: "replace/remove 时定位目标条目：完整内容或唯一子串" },
        importance: { type: "string", enum: ["critical", "normal", "low"] },
      },
      required: ["action", "target"],
      additionalProperties: false,
    },
  },
  {
    name: "mnemon_document_search",
    description: "检索 mnemon 项目档案（长篇叙事文档），返回标题、摘要、得分与片段。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number", description: "默认 20，上限 100" },
        include_archived: { type: "boolean", description: "是否包含已归档档案" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "mnemon_document_read",
    description: "读取一份项目档案的全文。可用 id 或标题关键词定位。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string", description: "标题关键词，找不到 id 时使用" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mnemon_document_write",
    description:
      "创建一份新项目档案，或更新已有档案。单档上限 2MB，活跃档案总量上限 10MB。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "update"] },
        id: { type: "string", description: "update 必填" },
        title: { type: "string", description: "上限 160 字符" },
        description: { type: "string", description: "摘要，上限 600 字符" },
        content: { type: "string", description: "Markdown 正文" },
        source_paths: { type: "array", items: { type: "string" } },
        session_ids: { type: "array", items: { type: "string" } },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "mnemon_document_archive",
    description: "归档一份项目档案（不删除文件，移入 archived 并从检索中移除）。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        summary: { type: "string", description: "归档说明" },
        document_revision: { type: "string", description: "可选，乐观并发校验" },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
];

const HANDLERS = {
  mnemon_status: () => toolStatus(),
  mnemon_recall: (a) => toolRecall(a),
  mnemon_remember: (a) => toolRemember(a),
  mnemon_document_search: (a) => toolDocumentSearch(a),
  mnemon_document_read: (a) => toolDocumentRead(a),
  mnemon_document_write: (a) => toolDocumentWrite(a),
  mnemon_document_archive: (a) => toolDocumentArchive(a),
};

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handle(req) {
  const { id, method, params } = req;
  const isNotification = id === undefined || id === null;

  try {
    if (method === "initialize") {
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "mnemon-bridge", version: "1.0.0" },
        },
      });
    }
    if (method === "notifications/initialized" || method === "initialized") return;
    if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
    if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments ?? {};
      const fn = HANDLERS[name];
      if (!fn) {
        return send({ jsonrpc: "2.0", id, result: { content: [text({ ok: false, error: "unknown tool: " + name })], isError: true } });
      }
      try {
        const out = await fn(args);
        return send({ jsonrpc: "2.0", id, result: { content: [out] } });
      } catch (err) {
        log("tool error " + name + ": " + err.message);
        return send({
          jsonrpc: "2.0",
          id,
          result: { content: [text({ ok: false, error: String(err.message || err) })], isError: true },
        });
      }
    }
    if (isNotification) return;
    return send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found: " + method } });
  } catch (err) {
    if (isNotification) return;
    send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(err.message || err) } });
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let queue = Promise.resolve();
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
  }
  queue = queue.then(() => handle(req)).catch((e) => log("fatal: " + e.message));
});
rl.on("close", () => {
  queue.finally(() => process.exit(0));
});
