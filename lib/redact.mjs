/**
 * 口令 / 密钥脱敏（mnemon 互通共用）
 *
 * 为什么需要：mnemon 的档案会被 recall 进 prompt，发往模型服务
 * （当前走 a6api 第三方中转），所以口令不能原样躺在档案里。
 *
 * 两轮设计：
 *   1. 上下文规则 —— 认出「用户名/口令」「密码：xxx」「api_key=」这类写法
 *   2. 已知值清除 —— 把第一轮认出的值从全文再扫一遍
 *
 * 第二轮不可省：同一个口令常以代码形式二次出现，例如
 * `crypt.crypt('<口令>', shadow_hash)`，那里没有「密码」这种上下文词。
 *
 * 规则刻意保守：值只吃 ASCII 凭据字符，且必须含数字或符号。
 * 否则「密码错误导致 ssh 连不上」会被误吃成「密码<已脱敏> ssh 连不上」。
 */

import { readFileSync } from "node:fs";

export const PLACEHOLDER = "‹已脱敏›";

// 「密码」后面常跟一层动词：密码是 / 密码：/ 密码 = / 密码已改为 / 密码被重置为…
// 只认常见的几个，不做模糊匹配，否则会把「密码错误导致 ssh 连不上」里的
// 「错误」当成值。
// 2026-11-19 补 `(?<![A-Za-z])`：避免命中 `chpasswd`、`passwd.bak-*` 这类词中间的 passwd。
const LABEL = String.raw`(?<![A-Za-z])(?:密码|口令|password|passwd|pwd)\s*(?:已|被)?\s*(?:重置为|重置成|重设为|改成|改为|设为|设置为|是|为|[:：=])?\s*`;

// 2026-11-19：值不允许以 `.` 开头 —— 那几乎一定是文件名后缀（`passwd.bak-*`、`group.bak-*`），
// 不是口令。此前该规则把这类文件名整段替换成 ‹已脱敏›，导致正文语义破损 + 每天误报一次。
const VALUE = String.raw`(?!\.)[A-Za-z0-9!@#$%^&*._+-]{4,64}`;

const REDACT_RULES = [
  {
    name: "user/pass",
    // root/<口令>、admin:xxxxx 这类「用户名/口令」写法。
    // 负向环视 + 值必须含数字 + 不含下划线，避免误伤 /root/Study_Hub 这类路径。
    re: /(?<![/\w])((?:root|admin|ubuntu|centos|debian)\s*[/:：]\s*)([A-Za-z0-9]{4,24})(?!\w)/g,
    fn: (m, p1, p2) => (/\d/.test(p2) ? p1 + PLACEHOLDER : m),
    secret: 2,
  },
  {
    name: "password-wrapped",
    // 口令常被 Markdown 包一层：密码 = **`<口令2>`**、密码：`xxx`。
    // 纯 password-label 规则吃不到，因为值首字符是 * 或反引号；
    // 而这类值如果全文只以这种形式出现过，第二轮 known-secret 也救不到
    // （第一轮从没把它认成口令）。所以必须单独一条，且保留包裹符只换中间。
    re: new RegExp(`(${LABEL})([*\`]{1,3})(${VALUE})([*\`]{1,3})`, "gi"),
    // 不校验首尾包裹符是否「配对」：`xxx`** 与 **`xxx`** 都出现过，
    // 严格配对会把后一种漏掉。反正值本身要含数字或符号，误伤面很小。
    fn: (m, p1, p2, p3, p4) => (/[\d!@#$%^&*]/.test(p3) ? p1 + p2 + PLACEHOLDER + p4 : m),
    secret: 3,
  },
  {
    name: "password-label",
    re: new RegExp(`(${LABEL})(${VALUE})`, "gi"),
    fn: (m, p1, p2) => (/[\d!@#$%^&*]/.test(p2) ? p1 + PLACEHOLDER : m),
    secret: 2,
  },
  {
    name: "token-literal",
    re: /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,})\b/g,
    fn: () => PLACEHOLDER,
  },
  {
    name: "key-assign",
    re: /((?:api[_-]?key|access[_-]?token|token|secret)\s*[:：=]\s*)([A-Za-z0-9._\-+/=]{12,})/gi,
    fn: (m, p1) => p1 + PLACEHOLDER,
    secret: 2,
  },
];

/**
 * 已知口令清单：secrets.local.txt（一行一个，可用 # 注释）。
 *
 * 为什么需要：有些口令在记忆里是以「裸列举」形式出现的，例如
 * 「刘文婧、Llama-Factory、<OLD_HOST_IP>、<口令>、宝塔……」——
 * 前面没有任何「密码/root」标签，任何上下文规则都认不出来，
 * 但它是真口令。所以维护一份本地清单，全文无条件清除。
 *
 * 这个文件不进版本库、不外传；缺失时该功能静默关闭。
 */
const KNOWN_SECRETS = (() => {
  try {
    return readFileSync(new URL("./secrets.local.txt", import.meta.url), "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#") && line.length >= 5);
  } catch {
    return [];
  }
})();

/**
 * @param {string} text
 * @returns {{ text: string, hits: Record<string, number> }}
 */
export function redact(text) {
  let out = text;
  const hits = {};
  const secrets = new Set(KNOWN_SECRETS);
  for (const rule of REDACT_RULES) {
    out = out.replace(rule.re, (...args) => {
      const whole = args[0];
      const next = rule.fn(...args);
      if (next !== whole) {
        hits[rule.name] = (hits[rule.name] ?? 0) + 1;
        const captured = rule.secret === undefined ? undefined : args[rule.secret];
        if (typeof captured === "string" && captured.length >= 5 && /[\d!@#$%^&*]/.test(captured)) {
          secrets.add(captured);
        }
      }
      return next;
    });
  }
  for (const s of secrets) {
    const parts = out.split(s);
    if (parts.length > 1) {
      // 上下文规则已替换过的不再重复计数：占位符里不含原值，split 自然为 1 段
      hits["known-secret"] = (hits["known-secret"] ?? 0) + (parts.length - 1);
      out = parts.join(PLACEHOLDER);
    }
  }
  return { text: out, hits };
}
