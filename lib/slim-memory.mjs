// 一次性瘦身：把 MEMORY.md 里过长的条目替换成短指针（全文已进 documents 档案）
// 用法: node slim-memory.mjs [--dry-run]
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = process.env.MNEMON_DATA_DIR || join(homedir(), ".mnemon");
const NM = process.env.DSH_NODE_MODULES || join(homedir(), ".dsh", "profiles", "desktop", "node_modules");
const toUrl = (p) => pathToFileURL(p).href;
const SCOPE = { workspaceId: ROOT };
const dry = process.argv.includes("--dry-run");

const rtMod = await import(toUrl(join(NM, "dsh-mnemon-source-runtime", "lib", "index.js")));
const rtSource = rtMod.createRuntimeMemorySource({ dataDir: ROOT }).create({
  configuration: { dataDir: ROOT },
  sourceInstanceKey: "mnemon-slim-runtime",
  sourceTypeId: "runtime",
});

const DOC = "详见档案《MEMORY.md 长条目归档》";

const CONTENTS = [
  "REA×Purge 协同打法（Purge 侦察→REA 反编译→回填 poc→attack_chain→report；REA 证据 ephemeral 须 export）见档案《MEMORY.md 长条目归档》第7节。",
  "REA 目录布局（home 层 patch、引擎 D:\\工具\\REA、.bat 禁中文路径用 %~dp0）见档案第6节。",
  "【纠错】5 个项目与 gitee 完全同步，此前「未推送 commit」是 origin/master 引用陈旧误报；判断前必须 git fetch --all --prune。",
  "DSH 两层 cordis patch（home 级优先、空文件会启动失败须写 []）见档案第5节。",
  "改 mnemon documents/index.json 每条须自带 relativePath，否则读取报 invalid document record 且活跃档案恒为 0。见档案第8节。",
  "DSH 桌面版在 D:\\工具\\DeepSeek，profile ~/.dsh/profiles/desktop；改插件禁跑 pnpm add/remove（会清空其他包），用手工操作。",
  "部署标准循环（删旧目录→clone→重建镜像→全量复测；纯 docker run，--env-file 注入密钥）见档案第4节。",
  "REA（rea-agents 6.7.0，MCP，207 工具）接入条目 id=rea-mcp，版本矩阵见档案第6节。"
];
const MATCHES = ["REA×Purge 协同","REA 接入 DSH 的目录布局","【纠错】5 个项目","DSH 两层 cordis patch","★ 改 mnemon 的 `documents/index.json`","DSH（DeepSeek Harness）桌面版 0.2.1-rc.2","部署标准循环：删除旧目录","REA（rea-agents 6.7.0"];
const PLAN = MATCHES.map((m,i)=>({match:m,content:CONTENTS[i]}));

const snap = await rtSource.manage({ scope: SCOPE, mode: "read", operation: "snapshot", input: null });
const entries = snap.value?.entries ?? [];
console.log("当前条目", entries.length);

let saved = 0;
for (const step of PLAN) {
  const hits = entries.filter((e) => e.target === "memory" && e.content.includes(step.match));
  if (hits.length !== 1) {
    console.log(`[跳过] ${step.match} → 命中 ${hits.length} 条`);
    continue;
  }
  const old = hits[0].content;
  const delta = Buffer.byteLength(old) - Buffer.byteLength(step.content);
  console.log(`[${dry ? "dry" : "改"}] ${step.match} ${Buffer.byteLength(old)}B → ${Buffer.byteLength(step.content)}B (${-delta})`);
  if (dry) { saved += delta; continue; }
  const res = await rtSource.manage({
    scope: SCOPE, mode: "write", operation: "mutate", confirmed: true,
    input: { action: "replace", target: "memory", oldText: old, content: step.content },
  });
  console.log("    revision", res.revision?.slice(0, 12));
  saved += delta;
}
console.log(`合计释放 ${saved} B`);
