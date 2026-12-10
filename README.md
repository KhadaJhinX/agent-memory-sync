# agent-memory-sync · 多端 Agent 记忆一致性同步

> 覆盖三端：**WorkBuddy（本机）· 本地 DSH · 云端 DSH**。
> 不绑定某一个宿主——任何「有本地记忆文件 + 有同步入口」的 Agent 都能接。

把「本机 Agent + 远程容器 A + 远程容器 B」三端的记忆文件与 SQLite 记忆库做成**一套**：
任一端新增，另两端在 10 分钟内跟上；任一端异常掉条，**写盘被拒绝**并留下现场快照。

> 起因是一次事故：某次「精简」让运行时条目从 48 条静默掉到 28 条，没有任何告警。
> 同步脚本按并集写回，把另外两端也一起改小了——一整天没人发现，丢了 15 条核心规则。
> 这套护栏就是为此加的。

---

## 它解决什么

多端 Agent 的记忆（`MEMORY.md` / `USER.md` / `mnemon.db` / `documents/`）天然会分叉：

| 常见做法 | 问题 |
|---|---|
| 手动 rsync | 会覆盖、会丢条、双向冲突无解 |
| 只在一端跑 | 另一端永远拿不到新内容 |
| 直接取并集写回 | 一旦某端「精简」，缩水会**传染**到所有端（上面那次事故） |

本项目做三件事：**并集合并 → 跌幅护栏 → 幂等重跑**。

---

## 设计

```
每 10 分钟（cron 分两档，见下）
   ① dsh-memory-sync   本地 MEMORY.md ──→ 云端 documents/active/local-dsh-longterm-*.md
                       云端 documents/ ──→ 本地 MEMORY.md 的「云端事实」节
   ② dsh-docs-sync     按落盘字节校准 documents/index.json 的 hash / size / updatedAt
   ③ dsh-memory-merge  两端 insights / edges / runtime 取并集，重建两端 MEMORY.md、USER.md
```

### 三个关键决策

**① 必须分档错峰**

`memory-sync` 往 `runtime/MEMORY.md` 写「云端事实」节，`memory-merge` 整份重建同一个文件。
同分钟跑会互相覆盖，所以：

| 车道 | 分钟 | 任务 |
|---|---|---|
| A | `0,10,20,30,40,50` | `memory-sync` → `docs-sync` |
| B | `5,15,25,35,45,55` | `memory-merge` |

**② 护栏放在写盘之前**

写盘前先比条目数与字节数，跌幅超过 **15%** 即判定异常：
拒绝覆盖、把现场快照存 `guard/`、写 `memory-coverage-alert.log`。

没有这道闸，一次「精简」就会顺着并集传到三端——这是真实踩过的坑。

**③ 写入必须原子**

所有落盘走「临时文件 + `rename`」，任何时刻被打断都不会留下半截文件；
`flock` 保证单实例，上一轮卡在隧道假死时直接跳过本轮而不是叠加进程。

---

## 实测

| 指标 | 结果 |
|---|---|
| 档案一致性 | **503 份**档案 sha256 **三端零差异**（12-10 复验；index.json 去 CR 后两端同值） |
| 运行时条目 | 两端 **61** 条逐条相同 |
| 体检 | 9 项只读检查 9/9 通过（只读，不动任何文件） |
| 单轮耗时 | memory-sync 7.3s + docs-sync 16.2s ≈ 23s（10 分钟周期绰绰有余） |

---

## 快速开始

```bash
git clone https://gitee.com/KhadaJhinX/agent-memory-sync.git
cd agent-memory-sync

# 1) 配环境（不配也能跑，默认值指向 /workspace/KhadaJhin）
export SYNC_CLOUD_ROOT=/workspace/KhadaJhin     # 云端项目根
export SYNC_SSH_KEY=~/.ssh/local_key            # 到本机的反向隧道私钥
export SYNC_WIN_USER=<you>                      # 本机 Windows 用户名

# 2) 先体检，只读、不动文件
python3 bin/verify-memory-health.mjs            # 或 node bin/verify-memory-health.mjs

# 3) 单轮同步
bash bin/mnemon-files.sh
python3 lib/dsh-memory-merge.py

# 4) 挂 cron（两档错峰，别写成同一分钟）
#  0,10,20,30,40,50 * * * * bash <ROOT>/keep/mnemon-files.sh
#  5,15,25,35,45,55 * * * * python3 <ROOT>/keep/dsh-memory-merge.py
```

---

## 目录

```
bin/   mnemon-files.sh          单实例 + 独立超时的调度入口
       mnemon-cli.mjs / mnemon-mcp-server.mjs  CLI 与 MCP 服务
       dump-docs.mjs            文档导出
       verify-memory-health.mjs 9 项只读体检
       sync-workbuddy-to-mnemon.mjs  本机 Agent → 记忆库
       heal-index-null.mjs      修索引空值
       clean-local-memory.mjs   洗本地原件（--show 先看）
lib/   dsh-docs-sync.py          documents/ 与索引校准（532 行）
       docs_manifest.py         文档清单生成（增量比对用）
       docs_write_index.py      索引重建：manifest + 归档 → index.json
       sync-wb-docs.py          WorkBuddy 文档 → mnemon
       dsh-memory-sync.py       文档层双向镜像
       dsh-memory-merge.py      并集合并 + 跌幅护栏
       memory-dirs.mjs          路径解析
       lock-retry.mjs           文件锁重试
       redact.mjs               凭据正则拦截（不是无差别清洗）
docs/  schedule.md（三端调度总表）· failure-modes.md（三次丢数据复盘）
```

## 为什么文件名还留着 `dsh-` 前缀

仓库名改成了 `agent-memory-sync`（它覆盖 WorkBuddy + 本地 DSH + 云端 DSH，不该绑定单宿主），
但**里面的脚本文件名一律没动**：`lib/dsh-memory-sync.py`、`lib/dsh-memory-merge.py`、`lib/dsh-docs-sync.py`。

原因很实际：这些文件名被生产环境的 17 条 cron 任务、巡检判活逻辑、日志与状态文件路径同时引用。
改名要同步改 cron、healthcheck 的判活项、日志轮转规则和状态文件，**任何一个漏掉就是一次静默故障**，
而收益只是"名字好看"。

> 这条判断本身比改名更有价值：**对外可以重新命名，对内在跑的东西不要为了美观去动。**
> 真要改，正确做法是新增别名（软链或包装脚本）+ 保留原名，跑满一个周期再切换。

---

## 注意

- `lib/redact.mjs` 只拦凭据，不做全文清洗；**不要拿它去 sed 二进制文件**（曾因此改坏过 SQLite）。
- 事故复盘见 `docs/failure-modes.md`，三段真实的丢数据场景与对应加固。

## 许可

MIT
