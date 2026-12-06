/**
 * documents 索引锁的重试包装
 *
 * DSH 桌面端开着时会自己写 documents，和 CLI 脚本抢 `.index.lock`。
 * 官方 `withLock` 内部只等 5 秒就抛 `timed out waiting for document lock`，
 * 所以调用层要自己退避重试。
 *
 * 不要手动删锁：模块自带「mtime 超 30 秒视为陈旧并清除」的逻辑，
 * 抢删反而可能打断 DSH 正在进行的写入。
 */

const LOCK_RE = /timed out waiting for document lock/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @template T
 * @param {string} label 日志前缀，例如 "snapshot"
 * @param {() => Promise<T>} fn
 * @param {{ tries?: number, onRetry?: (msg: string) => void }} [options]
 * @returns {Promise<T>}
 */
export async function withLockRetry(label, fn, { tries = 8, onRetry } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      const locked = LOCK_RE.test(String(error?.message ?? ""));
      if (!locked || attempt >= tries) throw error;
      const wait = attempt * 3000;
      onRetry?.(`${label}: 锁被占用，${wait / 1000}s 后重试 (${attempt}/${tries})`);
      await sleep(wait);
    }
  }
}
