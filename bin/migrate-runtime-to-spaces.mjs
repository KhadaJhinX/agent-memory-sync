// 把 runtime 里的「手册型」记忆迁进 memory-spaces(default = KhadaJhin)：
// 1) 逐条 mnemon remember 到 default（2026-11-08 前叫 yg-daily）（自带向量 + 实体图边）
// 2) 全部成功后才从 runtime 删除，失败则中止不动 runtime
// 用法: node migrate-runtime-to-spaces.mjs [--dry-run]
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";

const ROOT = join(homedir(), ".mnemon");
const NM = join(homedir(), ".dsh", "profiles", "desktop", "node_modules");
const NODE = process.execPath;
const CLI = join(homedir(), "AppData", "Roaming", "npm", "node_modules", "@mnemon-dev", "mnemon", "bin", "mnemon.js");
const STORE = "default"; // 2026-11-08 由 yg-daily 改名
const dry = process.argv.includes("--dry-run");

// 保留在常驻层：铁律、服务器、账号、DSH 入口、硬约束、偏好、纠错、本次两条
const KEEP = [1, 2, 3, 4, 5, 6, 7, 19, 28, 30, 34, 42, 43, 44];

const entries = JSON.parse(readFileSync(join(ROOT, "runtime", "memories.json"), "utf8")).entries ?? [];
const mem = entries.filter((x) => x.target === "memory");
const move = mem.map((x, i) => ({ i: i + 1, content: x.content })).filter((x) => !KEEP.includes(x.i));

console.log(`runtime memory ${mem.length} 条，待迁 ${move.length} 条`);

const env = {
  ...process.env,
  MNEMON_EMBED_ENDPOINT: "http://localhost:11434",
  MNEMON_EMBED_MODEL: "shaw/dmeta-embedding-zh:latest",
};

const run = (args) =>
  execFileSync(NODE, [CLI, ...args, "--store", STORE, "--data-dir", ROOT], {
    encoding: "utf8",
    env,
    timeout: 120000,
  });

const classify = (c) =>
  /教训|坑|陷阱|事故|误报|纠错|别|不要|必须|只能/.test(c) ? "insight" : "fact";

let ok = 0;
const failed = [];
for (const item of move) {
  const cat = classify(item.content);
  if (dry) {
    console.log(`[dry] #${item.i} ${cat} ${Buffer.byteLength(item.content)}B ${item.content.slice(0, 40)}`);
    ok++;
    continue;
  }
  try {
    const out = JSON.parse(run(["remember", item.content, "--cat", cat, "--imp", "3", "--source", "agent"]));
    if (out.action === "added" || out.action === "updated") {
      ok++;
      console.log(`[ok] #${item.i} ${cat} → ${String(out.id).slice(0, 8)}`);
    } else {
      failed.push({ i: item.i, why: out.action ?? "unknown" });
      console.log(`[??] #${item.i} action=${out.action}`);
    }
  } catch (e) {
    failed.push({ i: item.i, why: String(e.message).slice(0, 120) });
    console.log(`[FAIL] #${item.i} ${String(e.message).slice(0, 120)}`);
  }
}

console.log(`\n写入成功 ${ok}/${move.length}，失败 ${failed.length}`);
if (failed.length > 0) {
  console.log("存在失败，未改动 runtime。失败清单：", JSON.stringify(failed, null, 2));
  process.exit(1);
}

if (dry) {
  console.log("[dry] 全量写入路径可用；未删除任何 runtime 条目");
  process.exit(0);
}

// 2) 全部写入成功后，从 runtime 删除
const rtMod = await import(pathToFileURL(join(NM, "dsh-mnemon-source-runtime", "lib", "index.js")).href);
const rtSource = rtMod.createRuntimeMemorySource({ dataDir: ROOT }).create({
  configuration: { dataDir: ROOT },
  sourceInstanceKey: "mnemon-migrate-runtime",
  sourceTypeId: "runtime",
});
const SCOPE = { workspaceId: ROOT };

let removed = 0;
for (const item of move) {
  try {
    const res = await rtSource.manage({
      scope: SCOPE,
      mode: "write",
      operation: "mutate",
      confirmed: true,
      input: { action: "remove", target: "memory", oldText: item.content },
    });
    if (res?.value !== undefined || res?.revision !== undefined) removed++;
  } catch (e) {
    console.log(`[rm-FAIL] #${item.i} ${String(e.message).slice(0, 100)}`);
  }
}
console.log(`runtime 删除 ${removed}/${move.length} 条`);
