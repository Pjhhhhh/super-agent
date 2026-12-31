# Super Agent 架构说明书

Super Agent 是面向 macOS 的异步多代理协调器，当前主入口为 **Antigravity 桌面应用（AGY App）**。它让你在一个对话窗口里连续交办多件事：前台照常聊天与拍板，本机常驻协调服务（`Coordinator`）把后台工作派发到 `agy-cli` 隔离执行池（`Worker`）并行完成，并在确认实际产物后把结果送回原窗口。

领域术语以 [GLOSSARY.md](../GLOSSARY.md) 为准，关键权衡见 [docs/adr/](adr/)，宿主内部依赖见 [HOST-DEPENDENCIES.md](HOST-DEPENDENCIES.md)，默认关闭的暂缓能力见文末[已关闭功能](#5-已关闭功能)。

---

## 1. 一条消息如何走完全程

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <img alt="Super Agent 连续多任务工作架构（AGY App 核心主线）" src="assets/architecture.svg">
</picture>

> 网页版架构图：[docs/assets/architecture.html](assets/architecture.html)

一条消息从 AGY App 原窗口发出，到结果回到原窗口，按顺序经过 6 步：

1. **AGY App 发话与 Hook 分流**：Hook 监听每次发话。默认策略为 `passthrough`（直通原生模型）；开启 `auto-route` 后，从未进过 Super Agent 且已有原生模型回复的老会话自动免拦截直通，`/direct` 临时直通单轮，`/sa session off|on|inherit|status` 可固定单个窗口模式。需要协同的新发话被转发给本机常驻服务。
2. **Fast Path 直达与轻量 `Router` 研判**：已明确归属某个 `Ticket` 的追问、答复、暂停与恢复走零模型 Fast Path 直接处理；其余消息交给轻量常驻 `Router`（`agy-cli` 槽位）判断是直接回答普通问题、查询进度，还是创建或拆解 `Ticket`。若消息耗时超过软超时，先返回“已受理”避免卡住前台窗口。
3. **`Coordinator` 落账、租约与后台派单**：`Coordinator`（由 `launchd` 常驻保活）在单一 SQLite 库（WAL + `SAVEPOINT`）里原子记账，维护每份目录的权威 `Access Mode` 租约（`sa_lease`），并在事务外拉起隔离 `Worker`。服务重启时，确定性 `Watchdog` 自动对账：已完成的不重做、暂停的保持暂停、已退出且未完成的只读任务自动重排。
4. **隔离 `Worker` 执行与提问**：每个 `Worker` 在独立 `agy-cli` 会话里运行。只读检查直接读目标目录；写操作自动检查显式指定的嵌套独立 Git 仓库，并在同仓并发时分配独立 `git worktree` 互不覆盖。遇到需要人拍板的取舍或权限审批时，`Worker` 创建 `Attention` 暂停等待原窗口答复。
5. **`Quiescence` 静默确认与真实交付验收**：`Worker` 上报 `ready` 后，系统先核对代次与未决 `Attention`，再确认进程组已完全退出（`Quiescence`），最后按真实 Git 提交、工作区干净度与主分支祖先关系判定交付状态（`delivery-truth` 只认客观事实，不从回执文字猜“已合入”），必要时自动本地快进合入。
6. **`Outbox` 回投原窗口**：结果与提问统一写入 `Outbox` 并按原窗口通道去重合并发送。原窗口空闲时主动推送；繁忙时在下次发话自动补收。失败告警附带真实报错正文（去重并截断至 360 字）；超长合并消息可通过 `sa_read` 分页展开全文。

---

## 2. 核心分层与职责边界

系统按 5 层收拢职责，跨层只走明确契约：

| 层级 | 负责什么 | 主要文件 |
| --- | --- | --- |
| **领域纯内核** | `Trigger`/`Thread`/`Eval`/`Mandate`/`Ticket`/`Assignment`/`Report` 状态与端口契约（零外部依赖，禁止改动） | `vendor/deepseek/core/` |
| **协调与交付真相** | 事务账本、两阶段防裂脑派单、完工门禁、交付真相判定、`Outbox` 合并投递与确定性 `Watchdog` | `src/domain.ts`、`src/assignment-supervisor.ts`、`src/delivery-truth.ts`、`src/outbox-relay.ts`、`src/receipt-format.ts`、`src/watchdog.ts` |
| **前台分流与轻量路由** | Hook 分流、单会话常驻开关、`/direct` 直通租约、管理员隔离、Fast Path 与常驻 `Router` 会话管理 | `src/hooks/`、`src/resident-router.ts`、`src/router/`、`src/router-context-cache.ts` |
| **AGY 宿主适配边界** | 收拢所有 AGY 未公开细节：隔离目录与自定义 Agent、Language Server Connect-RPC、ACP 模型握手与日志解析、`agy-cli` 执行池 | `src/adapters/agy-host.ts`、`src/adapters/agy-ls-client.ts`、`src/adapters/agy-model-session.ts`、`src/adapters/agy-cli.ts`、`src/adapters/agy-transcript.ts` |
| **工作区与安全隔离** | 独立 `git worktree` 生命周期、嵌套独立仓自动识别、ACP 权限兜底与路径/凭据隔离 | `src/workspace-manager.ts`、`src/nested-workspace.ts`、`src/workspace-guard.ts`、`src/path-isolation.ts` |

配套操作与规格文档：安装与日常命令见[用户操作手册](USER-GUIDE.md)，授权分工见[Assignment 与 Policy 规格](ASSIGNMENT-POLICY.md)，正反边界见[核心不变量与边界](INVARIANTS-AND-BOUNDARIES.md)，宿主升级核对项见[AGY 宿主内部依赖清单](HOST-DEPENDENCIES.md)。

---

## 3. 工单三维度状态模型

对外视图通过 `TicketStateProjection` 将**执行状态**、**验收结论**与**交付状态**拆成三个独立维度，避免把“Worker 干完”误当成“成果已合入”：

```mermaid
flowchart LR
  subgraph Execution["执行状态 (TicketStatus)"]
    Q["queued / launching / running / waiting / verifying"]
    T["completed / failed / cancelled / paused / needs_reconcile"]
    Q --> T
  end
  subgraph Verify["验收结论 (VerificationFinding)"]
    V["saveVerificationFinding -> verification_result"]
  end
  subgraph Delivery["交付状态 (DeliveryStage)"]
    D1["computeDeliveryStage (在线投影)"]
    D2["deriveCompletedDeliveryStage (completed 真值)"]
    D1 --> D2
  end
  P["TicketStateProjection (必填 deliveryStage)"]
  C["消费端 (panel / cli / http-mcp / outbox-relay / receipt-format)"]
  T --> P
  V --> P
  D2 --> P
  P --> C
```

| 维度 | 取值与含义 | 唯一计算 / 写入入口 |
| --- | --- | --- |
| **执行状态** | `TicketStatus`：`queued`、`launching`、`running`、`waiting`、`verifying`、`pause_requested`、`paused`、`cancel_requested`、`cancelled`、`completed`、`failed`、`needs_reconcile` | `Domain` 状态机迁移，落盘 `sa_ticket_index.status` |
| **验收结论** | `VerificationFinding`：`passed`、`source`、`satisfied`、`missing`、`at` | `Domain.finishVerification` → `verification_result` |
| **交付状态** | `DeliveryStage`：`working`、`verified`、`pending_delivery`、`committed_unmerged`、`delivery_unconfirmed`、`delivered`、`needs_reconcile`、`aborted` | 在线 `Domain.computeDeliveryStage`；`completed` 态唯一委托 [delivery-truth.ts](../src/delivery-truth.ts) 的 `deriveCompletedDeliveryStage` |

---

## 4. 设计原则与上游致谢

- **刻意不做**：不依赖 `@deepseek-ai/dsh`、`Cordis` 或 `tmux`；当前仅支持本机单实例账本与执行端；不内置自动双审或远端 Auto-Merge；不绕过目标仓库权限与项目检查。
- **上游致谢**：领域模型与核心状态机衍生自 [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT，固定提交 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`），设计对照见[源头设计对照笔记](references/super-agent-design-exploration.md)。

---

## 5. 已关闭功能

以下模块代码保留在仓库中、默认由 `settings.json` 的 `features` 开关关闭（全为 `false`），按[开发路线](ROADMAP.md)分层接回：

| 模块 | 开关 | 接回层 |
| --- | --- | --- |
| `src/adapters/codex-app-server.ts` | `features.codexSurface` | L5 |
| `src/adapters/codex-router-driver.ts` | `features.codexSurface` | L5 |
| `src/adapters/codex-transcript.ts` | `features.codexSurface` | L5 |
| `src/codex-result.ts` | `features.codexSurface` | L5 |
| `src/codex-inbox.ts` | `features.codexSurface` | L5 |
| `src/inbox.ts`（及 CLI `agy` / `codex` / `inbox` / `await-outbox`） | `features.agyCliSurface` / `features.codexSurface` | L4 / L5 |
| `domain.ts` 跨窗接管（`sa_takeover`、`/router/foreground`、CLI `takeover`） | `features.crossSurfaceTakeover` | L4 / L5 |
| `src/adapters/seatbelt.ts` | `features.seatbelt` | L4 / L5 |
| `src/watchdog-semantic.ts` | `features.watchdogSemantic` | L6 以后 |
| `src/watchdog-anomaly.ts` | `features.watchdogAutoStop` | L6 以后 |
| `src/independent-watchdog.ts`（`sa_diagnose`、`/watchdog/explain`、CLI `watchdog`） | `features.independentWatchdog` | L6 以后 |
| `src/canary.ts`（CLI `canary`、`deploy --canary`） | `features.canaryGate` | L6 以后 |
| `src/report.ts` / `src/report-metrics.ts`（CLI `report`） | `features.ledgerReport` | L6 以后 |
| `src/decision-memory.ts`（`sa_memory`） | `features.decisionMemory` | L6 以后 |
| `src/source-poller.ts` / `src/local-source.ts`（`sa_subscribe`、`/sources/poll`、`/threads/lifecycle`、外部 `/events`） | `features.sourcePolling` | L6 以后 |
| `src/forge-channel.ts` / `src/forge-providers.ts` / `src/forge-delivery-runner.ts` | `features.forgeDelivery` | L6 以后 |
| `src/rex-observer.ts`（CLI `rex`） | `features.rexObserver` | L6 以后 |
| `src/model-proof.ts`（三级模型证明结单强门禁） | `features.modelProofGate` | L6 以后 |
| `domain.ts` 硬预算熔断（`checkAndTripHardBudget`） | `features.hardBudget` | L6 以后 |
