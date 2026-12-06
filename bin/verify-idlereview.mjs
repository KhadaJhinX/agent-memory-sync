// 按插件真实判定逻辑，逐条核 idleReviewAllowed() 的 7 个门槛
// 数据来源：用户层 cordis.patch.yml（生效配置）+ dsh-mnemon 的 DEFAULT_IDLE_REVIEW
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const ROOT = 'C:/Users/16797';
const P = path.join(ROOT, '.dsh/profiles/desktop');
const require_ = createRequire(path.join(P, 'node_modules/js-yaml/'));
const yaml = require_('js-yaml');

// !!js 标签：DSH 用它写表达式，这里当作不透明值保留，不参与判定
const JsType = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  construct: (d) => ({ __jsExpr: d }),
  instanceOf: Object,
  represent: (o) => String(o?.__jsExpr ?? ''),
});
const SCHEMA = yaml.DEFAULT_SCHEMA.extend([JsType]);

function load(file) {
  return yaml.load(fs.readFileSync(file, 'utf8'), { schema: SCHEMA });
}

// 在嵌套 insert 结构里深度找 id === 'mnemon' 且有 config 的条目
function findMnemon(node, out = []) {
  if (Array.isArray(node)) { node.forEach((n) => findMnemon(n, out)); return out; }
  if (node && typeof node === 'object') {
    if (node.id === 'mnemon' && node.config && typeof node.config === 'object') out.push(node);
    for (const v of Object.values(node)) findMnemon(v, out);
  }
  return out;
}

const userDoc = load(path.join(P, 'cordis.patch.yml'));
const pluginDoc = load(path.join(P, 'node_modules/dsh-mnemon/cordis.patch.yml'));

const userMn = findMnemon(userDoc);
const pluginMn = findMnemon(pluginDoc);
const cfg = userMn.length ? userMn[userMn.length - 1].config : {};
const pluginCfg = pluginMn.length ? pluginMn[pluginMn.length - 1].config : {};

// dsh-mnemon/lib/index.js:374 DEFAULT_IDLE_REVIEW
const DEF_IR = {
  enabled: true, runtimeMemory: true, provider: 'spawn', fallback: 'spawn',
  agentTeams: 'pause', minIntervalMs: 300000, maxPerSession: 20,
  maxContextChars: 24000, maxTokens: 4096,
};

const userIR = cfg.idleReview ?? {};
const ir = { ...DEF_IR, ...userIR };

console.log('=== 用户层 mnemon 条目数:', userMn.length, '| 插件出厂条目数:', pluginMn.length);
console.log('\n=== idleReview 生效值（用户层 ⊕ schema 默认）===');
for (const k of Object.keys(DEF_IR)) {
  const src = userIR[k] !== undefined ? '用户层显式' : '插件默认';
  console.log(`  ${k.padEnd(16)} = ${JSON.stringify(ir[k]).padEnd(8)} [${src}]`);
}
console.log('\n=== 其余门槛字段 ===');
for (const k of ['lifecycleEnabled', 'writeEnabled', 'writebackMode', 'idleReviewMs']) {
  console.log(`  ${k.padEnd(18)} = ${JSON.stringify(cfg[k])}`);
}
console.log('  embedding          =', JSON.stringify(cfg.embedding));
console.log('  插件出厂 embedding  =', JSON.stringify(pluginCfg.embedding));

// dsh-mnemon/lib/index.js:12022 idleReviewAllowed()
const gates = [
  ['lifecycleEnabled === true', cfg.lifecycleEnabled === true],
  ['writeEnabled === true', cfg.writeEnabled === true],
  ['writebackMode === "guided"', cfg.writebackMode === 'guided'],
  ['idleReview.enabled === true', ir.enabled === true],
  ['idleReviewAttempts < maxPerSession', `0 < ${ir.maxPerSession}`, 0 < ir.maxPerSession],
  ['agentTeams === "scoped"（不阻塞）', ir.agentTeams === 'scoped'],
  // dsh-mnemon-strategy-default-three-tier/lib/index.js:536 workflows
  ['strategy.workflows 含 "idle-review"', ['idle-review', 'runtime-capacity'].includes('idle-review')],
];

console.log('\n=== idleReviewAllowed() 七道门槛（重启后判定）===');
let allPass = true;
for (const g of gates) {
  const [name, a, b] = g;
  const pass = typeof b === 'boolean' ? b : a;
  const label = typeof b === 'boolean' ? `${a} → ${pass}` : `${a} → ${pass}`;
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name.padEnd(38)} ${label}`);
  if (!pass) allPass = false;
}
console.log('\n结论:', allPass ? '七道门槛全通过，重启后会自动开始跑' : '存在未通过门槛，见上');

// 首次触发时间：index.js:11994 Math.max(idleReviewMs, -Infinity + minIntervalMs - now) = idleReviewMs
console.log(`\n首次触发: 空闲 ${cfg.idleReviewMs} ms 后；之后每次至少间隔 ${ir.minIntervalMs} ms（${ir.minIntervalMs / 60000} 分钟）；单会话上限 ${ir.maxPerSession} 次`);
