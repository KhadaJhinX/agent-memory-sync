#!/usr/bin/env node
/**
 * 把 mnemon documents 全量导出成纯文本，便于用 grep 独立核对
 * （不依赖 redact() 自己的判断，避免「自己查自己」）。
 *
 *   node dump-docs.mjs <输出目录>
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { withLockRetry } from "../lib/lock-retry.mjs";

const OUT = process.argv[2] ?? join(homedir(), ".workbuddy", "mnemon-bridge", "dump");
const ROOT = process.env.MNEMON_DATA_DIR || join(homedir(), ".mnemon");
const NM = join(homedir(), ".dsh", "profiles", "desktop", "node_modules");
const toUrl = (p) => "file:///" + p.split("\\").join("/");
const SCOPE = { workspaceId: ROOT };

const mod = await import(toUrl(join(NM, "dsh-mnemon-source-documents", "lib", "index.js")));
const docs = mod.createDocumentsMemorySource({ dataDir: ROOT }).create({
  configuration: { dataDir: ROOT },
  sourceInstanceKey: "wb-sync-documents",
  sourceTypeId: "documents",
});

mkdirSync(OUT, { recursive: true });
const retryOpts = { onRetry: (msg) => process.stderr.write("[dump-docs] " + msg + "\n") };
const snap = await withLockRetry(
  "snapshot",
  () => docs.manage({ scope: SCOPE, mode: "read", operation: "snapshot", input: null }),
  retryOpts,
);
let i = 0;
const index = [];
for (const d of snap.value.documents ?? []) {
  i += 1;
  const cur = await withLockRetry(
    `read ${d.title}`,
    () => docs.manage({ scope: SCOPE, mode: "read", operation: "document", input: { id: d.id } }),
    retryOpts,
  );
  const name = `${String(i).padStart(2, "0")}-${d.id.slice(0, 8)}.md`;
  writeFileSync(
    join(OUT, name),
    `<!-- title: ${d.title} -->\n<!-- id: ${d.id} -->\n<!-- sizeBytes: ${d.sizeBytes} -->\n\n## description\n\n${cur.value?.description ?? ""}\n\n## content\n\n${cur.value?.content ?? ""}\n`,
    "utf8",
  );
  index.push({ name, title: d.title, sizeBytes: d.sizeBytes });
}
writeFileSync(join(OUT, "_index.json"), JSON.stringify(index, null, 2), "utf8");
console.log(JSON.stringify({ out: OUT, count: index.length }, null, 2));
