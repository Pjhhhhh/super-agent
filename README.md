# Super Agent

面向 macOS 本机多终端入口（`agy cli`、`agy app`、`codex cli`）与多代码托管平台（GitHub、Gitea 与纯本地目录）的异步多代理协调器。

![Super Agent 多端多仓协调架构](docs/assets/architecture.svg)

> 交互式架构图：[docs/assets/architecture.html](docs/assets/architecture.html)。

---

## 核心能力

- **前台派单与全双工回执**：`agy cli`、`agy app` 与 `codex cli` 默认直通（`passthrough`）。显式启用 `auto-route` 后，前台作为只读 `Router` 经 `sa_submit` 异步派单，`/direct` 支持单回合免检。`OutboxRelay` 与 `DeliveryLedger` 统一管理 SSE、心跳回投与 `inbox` 监听，并按 6 级 `DeliveryProof`（`stdout_sink` 至 `user_read`）与逐条 `SAVEPOINT` 审计投递状态。
- **事件订阅、撤回重评与父子工单**：`sa_submit.threads` 与 `sa_subscribe` 绑定 `Thread` 多对多订阅；支持外部评论增量轮询与五类本机来源。事件撤回或混批撤回时结束旧 `Eval`，仅重评剩余有效 `Trigger`。父子工单（`sa_spawn_subtask`）强制权限单调收敛与级联暂停/取消，子工单全完后自动重入父单验收。
- **紧凑 `Inline & Spill` 与 14 天热点折叠**：控制面与 Worker 回调均返回省略 `instructions` 原文的 `TicketSummaryView` 紧凑载荷，全文与 8 跳引用（含 `delivery:<id>`）经 `sa_read` 分页展开。超过 `archiveRetentionDays`（默认 14 天）的终态工单自动折叠，`status --include-archived` 与 `sa_read` 仍可直接读取。
- **分池调度、持久准入与多模型路由**：macOS `launchd` 保活唯一 `Coordinator`；`agy-app`、`agy-cli`（90s Warm Keep-Alive）与 `codex-cli` 维护独立并发池（默认 8，可配 10/10/10）。`ExecutionAdmission` 按 `(adapter, account, model)` 键持久化冷却与单次受控降级；`ModelRouter` 支持四角色分层路由与预算阻断。
- **独立巡检、长程记忆、A2A 与安全隔离**：`Watchdog` 结合异步 `kern.waketime` 与并发 `probeQuiescenceOnce` 巡检；独立 `super-agent watchdog --observe|--explain` 只读诊断失联与停滞。支持 `sa_memory` 跨月决策记忆、`a2a` / `exchange` 本机双实例受控协作、`trial` 预授权试修、`PrivacyGuard` 防泄漏脱敏，以及 `git worktree` + `gh` / `tea` 交付。

---

## 致谢与上游源头

本项目的领域模型、核心状态机与异步协调原则衍生自 DeepSeek Harness Team 开源的 [**dsh-superagent-prototype**](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT License）及设计文章《Super-agent 设计探索：迈向更自主的 Agent 系统》（逐章对照见 [源头设计对照笔记](docs/references/super-agent-design-exploration.md)）。

- **内核复用**：`vendor/deepseek/core/` 来自上游 `src/core`（提交 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`），保留 MIT License 与版权声明，详见 [vendor/deepseek/LICENSE](vendor/deepseek/LICENSE) 与 [vendor/deepseek/README.md](vendor/deepseek/README.md)。
- **架构演进**：上游原型绑定 `@deepseek-ai/dsh`、`Cordis`、`tmux` 与单一 GitHub 仓库；本项目保留其领域词汇与状态机内核，独立构建适配 macOS 三端输入、对口 `Worker` 池、双托管交付与 `launchd` + `rex` 观测的宿主层，详见 [架构溯源对比](docs/ARCHITECTURE.md#6-架构溯源与上游致谢)。

---

## 仓库结构

```text
super-agent/
├── AGENTS.md                        # 硬边界与工程校验索引
├── GLOSSARY.md                      # 领域术语唯一真源
├── bin/                             # super-agent CLI、auto-route-hook 与 MCP 桥接
├── docs/
│   ├── ARCHITECTURE.md              # 系统架构设计说明书
│   ├── ASSIGNMENT-POLICY.md         # Assignment 与 Policy 联合规格
│   ├── IMPLEMENTATION-STATUS.md     # 非云端 17 项目标实现与验收矩阵
│   ├── LOCAL-ACCEPTANCE.md          # 本机可靠性验收记录
│   ├── LOCAL-RELIABILITY-PLAN.md    # 本机可靠性边界与故障判定
│   ├── adr/                         # 架构决策记录 (ADR 0001~0004)
│   ├── agents/                      # 领域规则、Issue 跟踪与标签约定
│   ├── assets/                      # 架构图 (architecture.svg / architecture.html)
│   └── references/                  # DeepSeek 原设计稿与工程对照笔记
├── src/
│   ├── adapters/                    # agy-app / agy-cli / codex-app-server、Seatbelt 与转录采集
│   ├── a2a-delegation.ts            # 本机双实例 A2A 任务委派与撤权审计
│   ├── cli.ts                       # super-agent 主命令与 Worker 回调 CLI
│   ├── codex-inbox.ts               # 受控 Codex 前台 Unix Socket 回报轮
│   ├── codex-result.ts              # 只读 Codex 漏报补收核验
│   ├── contracts.ts                 # 核心类型契约与边界校验
│   ├── decision-memory.ts           # sa_memory 长期决策记忆与候选晋升
│   ├── delivery-audit.ts            # 投递全生命周期阶段审计
│   ├── delivery-ledger.ts           # 分级投递证据校验、禁越级守卫与逐条 SAVEPOINT 隔离
│   ├── domain.ts                    # 工单编排、O(1) 投影、两阶段派单与有序门禁
│   ├── event-stream.ts              # events.sock 只读 JSONL 事件流
│   ├── execution-admission.ts       # 持久化冷却准入控制与受控单次降级
│   ├── foreground-workbench.ts      # 工作台/SSH 身份映射与非人工系统回执
│   ├── forge-channel.ts             # GitHub (gh) / Gitea (tea + REST) PR 交付通道
│   ├── hooks-config.ts              # 双宿主 hooks.json 幂等安装与卸载
│   ├── http-mcp.ts                  # Coordinator HTTP MCP、心跳、前后台路由与守卫
│   ├── in-memory-adapter.ts         # 内存执行器替身（回归测试用）
│   ├── inbox.ts                     # 统一 SSE/Codex 前台回执收取客户端
│   ├── independent-watchdog.ts      # 独立只读诊断、卡顿问因与策略版本回滚
│   ├── launchd.ts                   # macOS 用户级 launchd 常驻配置生成
│   ├── local-exchange.ts            # 双实例报告引用双向确认交换
│   ├── local-source.ts              # 五类本机来源导入与去重归档
│   ├── model-router.ts              # 四角色多模型路由、预算阻断与降级决策
│   ├── outbox-relay.ts              # 统一 Outbox 中继：SSE、合并、去重与桌面提示
│   ├── panel.ts                     # MCP App 交互看板（含有效非缓存 Token 统计）
│   ├── paths.ts                     # $SUPER_AGENT_HOME 与 SUN_LEN 短路径解析
│   ├── prepare-worktree.ts          # 独立工作树异步准备入口
│   ├── privacy-guard.ts             # 凭据检测、脱敏与强拦截守卫
│   ├── rex-observer.ts              # super-agent rex 只读分屏观察器
│   ├── settings.ts                  # HostRoutingSettings 解析与校验
│   ├── source-poller.ts             # GitHub / Gitea 评论增量轮询
│   ├── store.ts                     # node:sqlite WAL 事务仓储、Outbox 与保存点
│   ├── subtasks.ts                  # 父子工单权限收敛与调度元数据
│   ├── trial-preauth.ts             # 隔离试修显式预授权与额度核销
│   ├── watchdog.ts                  # 异步 kern.waketime、并发探活与熔断
│   └── workspace-manager.ts         # git worktree 隔离与 sa-lease.json 只读镜像
├── verification/                    # 类型检查、不变量门禁与端到端回归测试 (npm run verify)
└── vendor/
    └── deepseek/core/               # 源自 dsh-superagent-prototype (MIT) 的领域内核
```

---

## 环境前置与校验

- **Node.js**：`>= 24.0.0`（内置 `node:sqlite`）
- **本机宿主**：`codex`（支持 `app-server`）与 / 或 `agy`（支持 `acp`）
- **托管 CLI**：`gh`（GitHub）与 / 或 `tea`（Gitea）
- **可选观察终端**：`rex`
- **隔离校验**：在独立 worktree 运行 `npm run verify:isolated`，依次执行 `npm run typecheck` 与 `npm run verify`。测试范围和限制见[本机可靠性验收记录](docs/LOCAL-ACCEPTANCE.md)。

---

## 本机前台与恢复

`super-agent status --all` 可查工单、接入端、当前会话与 `foregroundRevision`。下列命令用于独立测试实例，`$SA_HOME`、`$WS`、`$SESSION` 分别指实例目录、项目实际目录和目标前台的会话编号。

```sh
super-agent inbox --home "$SA_HOME" --workspace "$WS" --surface codex-cli --session "$SESSION"
super-agent watchdog --observe --once --home "$SA_HOME" --ticket T-01
```

1. **收取回执**：`inbox` 监听本机 SSE，空闲时向终端输出，`--once` 收取一批后退出。只有已经持有专用只读 Codex 前台的调用方，才可用 `--codex-socket` 指向当前用户的前台 Unix socket，并把 `--session` 设为该线程编号；默认不连接任何宿主 socket，也不接管独立 TUI。
2. **换窗与控制**：在同目录、同入口的目标窗口输入 `/sa takeover T-01 0`，最后一项须等于工单当前前台版本；或使用 `super-agent takeover T-01 --revision 0` 并带上实例、入口、目录和会话参数。启用路由时，明确的 `暂停 T-01`、`取消 T-01`、`恢复 T-01` 可经 Hook 直达；已接管的工单追加版本（如 `暂停 T-01 v1`）。审批必须明确 `--allow` 或 `--deny`（支持 `--once-approval`），普通问题用 `--reply`。
3. **只读巡检**：`watchdog --observe` 独立读取健康响应与账本，可用 `--ticket` 定位一单；`watchdog --explain` 输出卡顿原因与基础设施诊断。普通 `watchdog --once` 在线时由 Coordinator 对账，离线时只读。
4. **明确授权的试修**：对有可信验收命令、干净 Git 基线及有效只读预查报告的项目，通过 `preauth grant` 授予预授权后运行 `super-agent trial T-01 --report "$REPORT" --text "$SCOPE" --allow --revision 0` 申请独立工作树中的本地试修；未授权时不启动，试修不推送。
5. **长期决定与协作**：已绑定的前台可按用户要求用 `sa_memory` 记录、更正、撤回、查询或晋升（`propose`/`confirm`/`forget`）决定。本机双实例可通过 `a2a`（完整任务委派闭环）或 `exchange`（报告引用双向确认交换）协作。参数与边界见[系统架构设计说明书](docs/ARCHITECTURE.md)。

## 文档导航

- [系统架构设计说明书](docs/ARCHITECTURE.md)
- [Assignment 与 Policy 联合修复规格](docs/ASSIGNMENT-POLICY.md)
- [非云端实现与验收状态](docs/IMPLEMENTATION-STATUS.md)
- [本机可靠性验收记录](docs/LOCAL-ACCEPTANCE.md)
- [本机修复与验收方案](docs/LOCAL-RELIABILITY-PLAN.md)
- [源头设计对照笔记：Super-agent 设计探索](docs/references/super-agent-design-exploration.md)
- [领域词汇表 GLOSSARY](GLOSSARY.md)
- [架构决策记录 (ADR)](docs/adr/)
- [开源许可协议 MIT LICENSE](LICENSE)
