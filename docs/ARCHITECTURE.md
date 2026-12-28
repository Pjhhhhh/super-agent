# Super Agent 架构设计说明书

Super Agent 是面向 macOS 的异步多代理协调器，围绕**AGY App 连续多任务协调与后台并行执行**设计。系统基于 DeepSeek 开源领域内核 `vendor/deepseek/core/`（MIT）构建，当前主入口为 **Antigravity 桌面应用（`agy-app`）**，在 `Coordinator` 托管的常驻轻量 `Router`（`agy-cli` 槽位）下，后台执行由 **AGY CLI（`agy-cli`）** 执行池承接，完成多任务并行推进、工作区隔离与原窗回投。

领域核心词汇以 [GLOSSARY.md](../GLOSSARY.md) 为唯一真源，关键架构权衡见 [docs/adr/](adr/)，后置入口与暂缓功能统一收口在文末[已关闭功能](#7-已关闭功能)。

---

## 1. 设计目标与刻意不做项

### 1.1 目标
1. **AGY App 默认直通、按需自动路由**：默认策略为 `passthrough`。开启 `auto-route` 后，Hook 将前台纯文本发话转发至 `Coordinator` 托管的 `ResidentRouter`（前台重模型零调用）；归属明确的控制与答复优先走零模型 Fast Path。
2. **单前台主入口与后台隔离执行池**：当前仅开放 `agy-app` 主入口，后台执行由 `AgyCliAdapter`（`agy-cli` 池）承接。支持按 `router` / `worker` / `reviewer` / `watchdog` 角色及任务复杂度配置 `RoleModel` 与单次受控降级（`model-router.ts` 为冻结模块）。
3. **连续对话、多任务并行与工作区隔离**：前台随时发起新任务而不阻塞当前对话。只读调研、诊断与本地任务直接回传结论；涉及同仓并发修改的任务自动分配独立 `git worktree` 隔离执行，通过校验后保留或本地快进合入。SQLite `sa_lease` 维护权威三态 `AccessMode` 租约，并向 `<git-common-dir>/sa-lease.json` 输出只读诊断镜像。
4. **独立进程保活与确定性巡检**：`Coordinator` 由 macOS 用户级 `launchd` 常驻保活，内置 `watchdog.ts` 确定性静默探测与重启对账；MCP App 面板（`panel.ts` 为冻结模块）提供置顶审批与分账视图。

### 1.2 刻意不做项
- 不依赖 `@deepseek-ai/dsh`、`Cordis` 或 `tmux`。
- 当前仅支持本机单实例账本与本机执行端；云端托管与跨机器协作后置。
- 不内置双审或自动返修状态机；需要独立审查时直接提交普通只读 `role: 'reviewer'` 工单。
- 不默认开启远端仓库 Auto-Merge，不绕过目标仓库权限、项目检查与审批守卫。

---

## 2. 架构全景图与端到端流转

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <img alt="Super Agent 连续多任务工作架构" src="assets/architecture.svg">
</picture>

> 本图含已关闭功能，以[开发路线](ROADMAP.md)为准。网页版架构图：[docs/assets/architecture.html](assets/architecture.html)。

```text
1. 采集入队 (Source / Trigger / Thread)
   AGY App 经 Hook（src/hooks/）与 /router/turn 投递 Trigger
   -> 命中 local:T-* 且归属明确时走零模型 Fast Path
   -> 其余请求进入 ResidentRouter 回合队列
2. 研判拆单 (ResidentRouter / Eval / Decision / Mandate / Ticket)
   常驻轻量 Router（agy-cli 槽位）完成 Gate + Assessment 研判
   -> 产出 accept Decision、不可变 Mandate 与带编号 Ticket（支持父子工单权限单调收敛）
   -> 前台先拿到受理状态，follow 扩权通过 escalateFollow 建新单保留原单
3. 两阶段派单 (Coordinator / AssignmentSupervisor / ExecutionAdmission / Worker)
   ExecutionAdmission 校验 (adapter, account, model) 持久冷却，ModelRouter 选择任务模型
   -> SQLite 事务落账并写 sa_engine_effect
   -> 事务外由 AgyCliAdapter（agy-cli 池）拉起隔离 Worker，CAS 写入 running 与 sa_worker_handle
4. 挂起交互与确定性巡检 (Attention / Outbox / Watchdog)
   Worker 提问/审批创建 sa_attention 并即时回投，receipt-format 统一分段清洗与快捷操作指引
   watchdog.ts 结合 kern.waketime 执行静默探测与重启对账
5. 统一完成验收与投递 (Quiescence / LandingGate / DeliveryLedger)
   隔离写单经 WorkspaceManager.prepareIsolatedWriteReport 与本地快进合入核验提交与干净度
   -> ready Report 依次过 [1] 版本代次/线程/未决 Attention 核验 -> [2] confirmQuiescence 静默确权
   -> [3] 依赖快照、子单汇聚、项目检查与 verifiedCommit 验收
   -> DeliveryLedger 校验 6 级 DeliveryProof 并逐条 SAVEPOINT 审计投递，支持 sa_read 全文找回
```

---

## 3. 核心领域概念与模块契约

系统复用 `vendor/deepseek/core/` 的五个零外部依赖内核部件（`Intake`、`Evals`、`Tickets`、`Assignments`、`Replies`）及端口契约（`Ports`）：

| 对象 / 部件 | 核心职责 | 基数与演进边界 |
|---|---|---|
| `Intake` / `Trigger` / `Thread` | 不可变外部事件按 `Thread` 序列串行归档 | `Thread 1:N Trigger`；同一 `Thread` 同时仅允许一个活跃 `Eval` |
| `Evals` / `Decision` / `Mandate` | `Gate`（来源鉴权）+ `Assessment`（语义研判）产出裁决 | `Eval -> Decision`；`accept` 为每张 `Ticket` 生成不可变 `Mandate` |
| `Tickets` / `Ticket` / `Assignment` | `Ticket` 承载需求版本、`dependencies`、父子关系与模型锁定 | `Ticket 1:N Assignment`；每次重启或权限重构递增单调 `generation` |
| `Replies` / `Report` / `Attention` / `Outbox` | 结构化进展/完工结论、阻塞审批项及对外回投账本 | `Assignment -> Report / Attention`；`Outbox` 经 `DeliveryLedger` 按精确 `ChannelRef` 原路发送 |

### 3.1 `source:local`、`Outbox` 与工作区隔离
- **`source:local` 内置入口**：驻留在 `Coordinator` 进程内部，将 HTTP MCP 与本地 CLI 请求标准化为 `Trigger`（`"local:agy-app"` 等）。
- **`Outbox` 回投、合并与分级确认**：由 [outbox-relay.ts](../src/outbox-relay.ts)、[delivery-ledger.ts](../src/delivery-ledger.ts)（冻结）、[delivery-audit.ts](../src/delivery-audit.ts)（冻结）与 [receipt-format.ts](../src/receipt-format.ts) 协同：
  - `Attention` 与 `immediate` / `failed` / `needs_reconcile` 告警绕过合并延迟立即投递。
  - `formatReceiptBody` 剥离内部机器前缀、脱敏残留工作树绝对路径、消除重复标题，并在非代码块区域规范化为 `\n\n` 分段防 CommonMark 折叠，自动附带应用内快捷指引。
  - `formatCompactReceiptFooter` 将模型与有效非缓存 Token 遥测压缩为单行弱化页脚，对外默认隐藏裸 `T-` 编号与正常通过验收套话。
  - 常规进展按 `ChannelRef` 合并 2 秒；单批 `<=6` 条内联保留全文，超 6 条通过 `sa_read`（`outbox:pending` / `outbox:<id>`）按需找回。
  - `DeliveryLedger` 定义 6 级 `DeliveryProof` 并校验单调升级与工作区归属，每条确认使用独立 `SAVEPOINT` 保证幂等。
- **权威租约与三态 `git worktree`**：
  - SQLite `sa_lease` 是全机目录 `AccessMode` 租约的唯一权威真源；工作区按 `(repoCommonDir, worktreePath)` 识别。提交后异步写入 `<repoCommonDir>/sa-lease.json` 作为只读诊断镜像。
  - `isolateWorktree` 未指定时遇同仓并发占用自动分配独立 `git worktree`（语义分支 slug + 6 位短哈希，不含 `t-\d+`）；`true` 强制隔离；`false` 冲突时排队。
  - [workspace-manager.ts](../src/workspace-manager.ts) 统一过滤指向主仓的未暂存 `node_modules` 软链（保留暂存、外链与真实文件检测），并在回收前安全解链。

### 3.2 `Router`（常驻轻量协调器）
- **Hook 分流与 `agy-cli` 槽位**：默认策略为 `passthrough`。启用 `auto-route` 后，[src/hooks/](../src/hooks/)（`bin/auto-route-hook.mjs` 为薄入口）将 AGY App 纯文本发话转发至 `ResidentRouter`（[resident-router.ts](../src/resident-router.ts)）：
  - 使用 `agy-cli` 槽位（默认 `gemini-helium-low`）。
  - 默认软超时为 `13.5s`（`DEFAULT_SOFT_TIMEOUT_MS = 13_500`，相对 Hook `23.5s` 预留 `10s` 裕量），超时先返回异步受理回执并拦住前台重模型，完成后经 `Outbox` 回投；[router-context-cache.ts](../src/router-context-cache.ts) 在轮转新会话首轮恢复最近 5 轮摘要。
  - 达到软轮转阈值（默认 `35` 轮或累计缓存 `1,000,000` Token）自动在回合间轮转新会话，停机排空期间对已生效操作记录 `reconciled_after_restart`。
  - `/direct <任务>` 签发 5 分钟单轮直通租约，在 `Stop` 或下轮非 `/direct` 输入时撤销；[admin-isolation.ts](../src/hooks/admin-isolation.ts) 守卫 `admin/` 与 `backups/` 隔离边界。
- **Fast Path 与异步受理**：明确归属且无歧义的祈使短句与按标题精确控制走零模型 Fast Path；疑问句、引用句与歧义标题交回 `Router` 澄清。`sa_submit` 立即返回受理状态；`sa_follow` 遇扩权请求时保持原 `Mandate` 不变并通过 `escalateFollow` 创建新工单。
- **父子工单**：`sa_spawn_subtask`（[subtasks.ts](../src/subtasks.ts)）强制权限、交付与工作区单调收敛，父工单暂停或取消级联作用于非终态子单与内部子代理；子单全部完成后父单自动重入验收。
- **分账与召回**：分别核算 `Router` 自耗与 `Worker` 池消耗（含 AGY 内部 Subagent 分项），单独记录有效非缓存 Token。`Domain.read`（`sa_read`）支持沿事件、线程、工单、分派、报告、证据与投递链式分页展开。

### 3.3 `Coordinator`（单守护进程、CLI 与 HTTP MCP 契约）
- **单真源账本与 `O(1)` 批量投影**：`Store` 在单一 `node:sqlite`（WAL + `FULL` 同步）库内维护聚合表、`sa_engine_effect`、`sa_engine_event`、`sa_outbox`、`sa_router_session` 及 4 张规范化索引表（`sa_ticket_index`、`sa_worker_handle`、`sa_attention`、`sa_lease`）。`Domain.projectRows` 批量预加载 Handle、待处理 `Attention` 与 `Lease`。默认按 `archiveRetentionDays: 14` 折叠超期终态工单（活跃工单恒可见，可通过 `--include-archived` 与 `sa_read` 直读）。
- **两阶段防裂脑派单**：`Store.atomic()` 外层采用 `BEGIN IMMEDIATE`、嵌套使用 `SAVEPOINT`。派单分两阶段执行：1）事务内置 `launching` 并写入 `launch_attempt_id`；2）事务外拉起 `Worker` 并落盘 `sa_worker_handle`，再以 `(assignmentId, generation, launchAttemptId)` 原子 CAS 切入 `running`。`reconcileStartup` 重启时核验 `launching` 与 `running` 的静默状态：已退出无报告的 `live_read` 自动重排，`write` / `exclusive_exec` 保留租约置 `needs_reconcile`。
- **目录布局与短路径 Socket**：`$SUPER_AGENT_HOME` 默认 `~/.local/state/super-agent/`（`0700`，含受隔离的 `admin/` 与 `backups/`）；正式配置位于 `~/.config/super-agent/settings.json`（`0600`）。`events.sock` 置于 `${TMPDIR:-/tmp}/sa-<uid>-<homeHash8>/`（`0700`，路径严格低于 80 字节以规避 macOS `SUN_LEN` 限制）。
- **核心 CLI 命令分组**（参数细节与示例见[用户操作手册](USER-GUIDE.md)）：
  - 安装、运维与诊断：`daemon`、`deploy`、`doctor`、`backup`、`install-launchd`、`install-hooks`
  - 开关：`on`、`off`、`policy`
  - 观察与读取：`status`、`read`、`watch`
  - 工单、控制与审批：`submit`、`follow`、`spawn-subtask`、`pause`、`resume`、`cancel`、`approve`
  - Worker 回调：`worker-progress`、`worker-attention`、`worker-report`
- **环回 Streamable HTTP MCP 与鉴权**：
  - 单个 `Coordinator` 在 `http://127.0.0.1:<port>` 提供服务；stdio 宿主通过 [src/bridges/](../src/bridges/)（`bin/router-mcp-bridge.mjs` 与 `bin/worker-mcp-bridge.mjs` 为薄入口，按 `mtimeMs` 缓存凭证并在 `401` 或网络错误时刷新重试）接入。
  - `/mcp` 默认仅暴露核心 Router 工具（含面板资源 `ui://super-agent/panel.html`），校验 `Authorization: Bearer <auth.token>`、`Host` 与本地 `Origin` 白名单；已关闭功能对应的 MCP 工具默认不注册。
  - `/mcp/worker` 暴露 `sa_worker_progress`、`sa_worker_attention`、`sa_worker_report` 与 `sa_worker_handback`，硬绑定短期令牌（`0600` 凭证文件传递），`generation` 终止即吊销。
  - 核心控制面与运维 HTTP 路由包含：`/healthz`、`/policy`、`/router/turn`、`/router/heartbeat`、`/router/push-claim`、`/router/delivery-audit`、`/watchdog/once`、`/backup` 与管理令牌门控的 `/admin/reconcile-cancel`。
  - 桌面 `agy-app` 使用 `~/.gemini/antigravity`；`agy-cli` Worker 隔离解析至 `~/.gemini/antigravity-cli`（独立 Worker 目录位于 `$SUPER_AGENT_HOME/agy-gemini-workers/`）。

### 3.4 `Executor` 与 `AssignmentSupervisor`
`Coordinator` 按 `agy-cli` 执行池核算并发配额（默认 `8`，`guardrails.maxExclusiveExec` 默认 `4`），并由 `ExecutionAdmission`（[execution-admission.ts](../src/execution-admission.ts)）按 `(adapter, account, model)` 持久化冷却与单次受控降级。核心端口契约定义于 [src/contracts.ts](../src/contracts.ts)。

- **`AgyCliAdapter`（`agy-cli` 池）**：以独立进程组拉起 `agy acp --dangerously-skip-permissions`。支持 90 秒 Warm Keep-Alive、跨 chunk `429` 止损、ACP 权限兜底校验（[workspace-guard.ts](../src/workspace-guard.ts)）、`[sa-input]` 信封核对、只读补收及父子 Subagent Token 归集。
- **无目录会话（`sa:no-workspace`）**：对 `agy-cli` 执行池开放，锁定 `live_read` 与 `local_only`，免写 `sa_lease`。
- **监督与运维模块**：[assignment-supervisor.ts](../src/assignment-supervisor.ts) 统一收口适配器回调绑定、Worker 令牌签发与吊销、串行审批桥接、分泳道派单、单通道完工验收与停机排空；跨适配器进程组探测收敛至 [process-group.ts](../src/adapters/process-group.ts)。运维底座包含 [deploy.ts](../src/deploy.ts)（冻结）、[backup.ts](../src/backup.ts) 与 [host-version.ts](../src/host-version.ts)。

### 3.5 `Watchdog`（确定性静默探测与重启对账）
默认仅启用 [watchdog.ts](../src/watchdog.ts) 的确定性部分：随 `Coordinator` 定时调度，等待 `Attention`、处于 `verifying`（`parent_join`）及受冷却键影响的工单豁免超时；通过异步 `sysctl kern.waketime` 与默认 `120s` 宽限期防休眠误判。探测阶段优先调用 `probeQuiescenceOnce`（有界并发上限 `6`），再串行提交 CAS 对账。语义诊断、自动暂停与独立调参进程已默认关闭。

---

## 4. 角色模型配置体系（`RoleModel`）

配置文件 `~/.config/super-agent/settings.json` 通过 [settings.ts](../src/settings.ts) 执行严格白名单与推理档位强校验（完整合法示例见[用户操作手册](USER-GUIDE.md#4-配置模型与仓库验收)）。

关键实现约束：
- **顶层与池配置**：允许字段与默认值见 `ALLOWED_TOP_LEVEL_KEYS`（含 `features`）与 `DEFAULT_HOST_ROUTING_SETTINGS`（`schemaVersion: 2`、`maxWorkers: 8`、`maxExclusiveExec: 4`、`archiveRetentionDays: 14`、`outboxRetentionDays: 7`、`routerSessionArchiveDays: 7`）。
- **池共享与 `adapter` 托管**：`agy-app` 与 `agy-cli` 共享 `pools['agy-cli']` 配置。`pools.<pool>.adapter` 为系统按池托管字段，读取时强制忽略用户写入值。
- **角色路由与基础模型检查**：支持 `router`、`worker`、`reviewer`、`watchdog` 与 `taskModels`（`simple | standard | complex | analysis`）。`reasoningEffort` 支持 5 档（`low | medium | high | xhigh | max`）。[model-evidence.ts](../src/model-evidence.ts) 负责基础模型名归一化与推理强度一致性检查。
- **非撤销授权**：升级 `Policy` 或修改配置不撤销既有 `Mandate`；重入队列工单在重调度时通过 `policy.revalidate` 校验新规则。

---

## 5. 并发不变量与有序完工门禁

授权分工与生命周期规则以 [ASSIGNMENT-POLICY.md](ASSIGNMENT-POLICY.md) 为准，核心域正反真值表见 [INVARIANTS-AND-BOUNDARIES.md](INVARIANTS-AND-BOUNDARIES.md)。

- **引用读取、事件门禁与模型握手深模块**：[reference-reader.ts](../src/reference-reader.ts) 统一引用协议（含 `router-turn:`、`outbox:pending` 与 `outbox:<id>`）的鉴权与分页读取；[event-attention-gate.ts](../src/event-attention-gate.ts) 收口多义澄清、外部未授信输入隔离推进及按窗口暂缓判定；[agy-model-session.ts](../src/adapters/agy-model-session.ts) 收口 AGY ACP 会话模型握手。
- **有序完工门禁**：

```text
Worker 提交 ready Report（隔离写单经 prepareIsolatedWriteReport 核验干净度与相对基线新提交）
  ├─ [1] 核对 Assignment、代次、线程、轮次、版本、未投输入与未决 Attention
  ├─ [2] Executor.confirmQuiescence 核实原执行静默（未知或失联则入 needs_reconcile 保锁）
  └─ [3] 核验依赖快照、子单完成态与工作区检查（传入 baseCommit 与 requireClean）
         └─ 全部通过后原子置 completed，释放租约与运行槽，推进下游与父工单验收
```

- **停止与核销**：`pause` 与 `cancel` 先登记意图再独立向原执行端请求停止。仍可能写入时保留租约，`needs_reconcile` 须经管理员显式核销（见[用户操作手册](USER-GUIDE.md#人工核销-needs_reconcile)）。

### 5.1 统一工单状态模型（三维度独立投影）

工单的对外视图（`TicketSummaryView` / `TicketView`）继承必填类型约束 `TicketStateProjection`（定义于 [contracts.ts](../src/contracts.ts)），将**执行状态**、**验收结论**与**交付状态**拆分为三个独立维度，避免仅凭 `completed` 混淆“Worker 干完”与“成果已交付”：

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

| 维度 | 类型与取值 | 唯一计算 / 写入函数 | 落盘位置 |
|---|---|---|---|
| **执行状态** | `TicketStatus`：`queued`、`launching`、`running`、`waiting`、`verifying`、`pause_requested`、`paused`、`cancel_requested`、`cancelled`、`completed`、`failed`、`needs_reconcile` | `Domain` 状态机迁移（`dispatch` / `prepareVerification` / `finishVerification` / `commitResult` / `control` / `needsReconcile`） | `sa_ticket_index.status` |
| **验收结论** | `VerificationFinding`：`passed`、`source`、`satisfied`、`missing`、`at` | `Domain.finishVerification` 调用 `Domain.saveVerificationFinding` 写入，经 `Domain.buildTicketSummaryView` 投影 | `verification_result` 文档 |
| **交付状态** | `DeliveryStage`：`working`、`verified`、`pending_delivery`、`committed_unmerged`、`delivery_unconfirmed`、`delivered`、`needs_reconcile`、`aborted` | 在线由 `Domain.computeDeliveryStage` 唯一计算；`completed` 态交付真值唯一委托 [delivery-truth.ts](../src/delivery-truth.ts) 的 `deriveCompletedDeliveryStage`（辅以 `isCompletedDeliverySatisfied` 判定），离线只读报表复用同一函数 | 实时投影至 `TicketStateProjection.deliveryStage` |

- **消费原则**：所有消费端（`panel.ts`、`cli.ts`、`http-mcp.ts`、`outbox-relay.ts`、`receipt-format.ts` 等）只读取服务端投影 `TicketStateProjection`，禁止仅凭 `status === 'completed'` 自行推导交付状态。离线只读报表归属见 §7“已关闭功能”表。

---

## 6. 架构溯源与上游致谢

本项目的领域模型与核心状态机衍生自 [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT License，提交 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`）及设计文章《Super-agent 设计探索》（逐章对照见[源头设计对照笔记](references/super-agent-design-exploration.md)）。

| 维度 | 上游 `dsh-superagent-prototype` | 本项目当前核心主线 |
|---|---|---|
| **核心词汇与状态机 (`src/core`)** | `Source`、`Trigger`、`Thread`、`Eval`、`Mandate`、`Ticket`、`Assignment`、`Executor`、`Outbox` | 沿用原生概念与 `vendor/deepseek/core` 纯状态机边界 |
| **持久化账本与事务** | 单仓 `node:sqlite` JSON 聚合与 `Outbox` | WAL + `SAVEPOINT` 单真源、`O(1)` 批量投影、两阶段派单、`DeliveryLedger` 逐条审计与先静默后门禁 |
| **控制入口与观察界面** | `@deepseek-ai/dsh` + `Cordis` + Web Panel + `tmux` | 去 DSH 化：AGY App + `ResidentRouter` + `launchd` + MCP 面板 |
| **Worker 端口与 `RoleModel`** | 面向 `dsh-superagent-router` / `worker` 预设 | `agy-cli` 执行池，配 `AssignmentSupervisor` 与 `ExecutionAdmission` |
| **仓库支持与交付通道** | 绑定单一 `github.com` 仓库与 `gh` CLI | `SQLite sa_lease` 单真源 + 只读镜像 + 三态 `worktree` + 本地快进合入 |

---

## 7. 已关闭功能

以下模块代码保留在仓库中、默认由 `settings.json` 的 `features` 开关关闭（全为 `false`），按[开发路线](ROADMAP.md)分层接回：

| 模块 | 开关 | 接回层 |
|---|---|---|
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
