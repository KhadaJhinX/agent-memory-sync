#!/bin/bash
# ── 沙箱 DSH <-> 本地 DSH：文件层同步（每 10 分钟第 0 分钟档）───────────────
# 2026-11-17 用户要求把三条记忆任务合并成两条 cron：
#   组 A（本脚本，0,10,20,30,40,50）：dsh-memory-sync + dsh-docs-sync
#   组 B（5,15,25,35,45,55）：dsh-memory-merge
#
# 为什么这么分：dsh-memory-sync 和 dsh-memory-merge **都写 runtime/MEMORY.md**
# （前者写「云端事实」节，后者整份重建），同时跑会互相覆盖，必须错开。
# 而 dsh-docs-sync 只碰 documents/，与两者都不共享文件，所以可以和 memory-sync 串一串。
#
# 顺序：memory-sync 先写 local-dsh-longterm-*.md 正文，docs-sync 再按落盘字节校准索引，
# 反过来会让索引落后一轮。
#
# 耗时实测：memory-sync 7.3s + docs-sync 16.2s ≈ 23s，10 分钟周期绰绰有余。
# 两个脚本各自写自己的日志与心跳，healthcheck 判活逻辑不受影响。

K="${KJ_ROOT:-/workspace/KhadaJhin}/keep"
LOCK=$K/.mnemon-files.lock

# 单实例：上一轮若卡住（隧道假死等），跳过本轮而不是叠加进程
exec 9>"$LOCK"
if ! flock -n 9; then
  echo "$(date '+%F %T') 上一轮仍在运行，跳过" >> "$K/logs/mnemon-files.log"
  exit 0
fi

# 各自独立超时：任一环节卡死不得拖累另一环节
timeout 300 "$K/dsh-memory-sync.py" || echo "$(date '+%F %T') memory-sync rc=$?" >> "$K/logs/mnemon-files.log"
timeout 420 "$K/dsh-docs-sync.py"   || echo "$(date '+%F %T') docs-sync rc=$?"   >> "$K/logs/mnemon-files.log"

# ── 同步后脱敏校验（2026-12-10 新增，闭环关键）──────────────────────────────
# 上面两个脚本会把「云端 -> 本地」和「本地 -> 云端」的档案各搬一遍。若被搬的
# 内容里带明文（例如某个外部 agent 直接 cp 进来的档案，绕过了所有脱敏入口），
# 它会被同步扩散到三端。原来要等 06:00 或人工体检才发现。
# 这里在每次同步后立刻跑一次脱敏（apply），发现即修，修完再扫一遍确认干净；
# 仍然不干净就记 ALERT —— 那种情况一般是被写死权限或文件被占用，需要人工看。
# 用独立锁，避免与 */30 的 secret-scan 主任务抢同一把锁而互相跳过。
# 依赖：同目录的 secret-scan.sh（见 sandbox-ops 仓库 scripts/secret-scan.sh）。
(
  if flock -n 8; then
    _out=$(timeout 180 /bin/bash "$K/secret-scan.sh" 2>&1)
    case "$_out" in
      *FAIL*|*ROLLBACK*) echo "$(date '+%F %T') ALERT secret-scan: $_out" >> "$K/logs/mnemon-files.log" ;;
    esac
  fi
) 8>"$K/.mnemon-files-redact.lock"

exit 0
