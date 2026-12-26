# Super Agent 架构设计说明书

Super Agent 是面向 macOS 的异步多代理协调器，核心围绕**连续多任务协调与按需交付**设计。系统基于 DeepSeek 开源领域内核 `vendor/deepseek/core/`（MIT）构建，统一协调三个平等的前台入口（`SurfaceKey`）——**Antigravity 桌面应用（`agy app`）**、**Antigravity 终端（`agy cli`）**与 **Codex 终端（`codex cli`）**。在 `Coordinator` 托管的双生态常驻轻量 `Router` 下，后台执行收敛至 **AGY CLI（`agy-cli`）**与 **Codex CLI（`codex-cli`）**双执行池（`ExecutionPoolKey`），完成多任务并行推进、工作区隔离、非阻塞巡检、跨体系主动接管迁移与按需 PR 交付。

领域核心词汇以 [GLOSSARY.md](../GLOSSARY.md) 为唯一真源，关键架构权衡见 [docs/adr/](adr/)。

---

## 1. 设计目标与刻意不做项

### 1.1 目标
1. **交互与离线事件驱动**：三前台入口默认直通（`passthrough`）。开启 `auto-route` 后，Hook 将前台纯文本发话转发至 `Coordinator` 托管的 `ResidentRouter`（前台重模型零调用）；归属明确的控制与答复优先走零模型 Fast Path。无活跃前台且无事件时零模型调用；受信来源明确允许预查时发起离线评估（命中订阅走 Fast Path，外部写事件默认需人工 `needsApproval` 审批）。
2. **三前台入口与双后台执行池**：保留 `agy-app`、`agy-cli`、`codex-cli` 三个平等前台入口；后台执行由 `AgyCliAdapter`（`agy-cli`）与 `CodexAppServerAdapter`（`codex-cli`）承接，默认映射 `agy-app → agy-cli`、`agy-cli → agy-cli`、`codex-cli → codex-cli`。`agy-app` 与 `agy-cli` 共享 `agy-cli` 池配额，限流不跨体系自动转移。支持按 `router` / `worker` / `reviewer` / `watchdog` 角色及任务复杂度配置 `RoleModel` 与单次受控降级。
3. **连续对话、多任务并行与按需交付**：前台随时发起新任务而不阻塞当前对话。只读调研、诊断与本地任务直接回传结论；涉及同仓并发修改的任务自动分配独立 `git worktree` 隔离执行，通过验收后可按需本地保留、合入或通过 `gh`（GitHub）/ `tea`（Gitea CLI，未登录时回退 REST 接口）创建 PR。SQLite `sa_lease` 维护权威三态 `AccessMode` 租约，并向 `<git-common-dir>/sa-lease.json` 输出只读诊断镜像。
4. **独立进程保活与无劫持观察**：`Coordinator` 由 macOS 用户级 `launchd` 常驻保活，内置确定性异常快停、L2 只读语义巡检并辅以独立只读 `Watchdog` 探活。`super-agent rex` 驱动 `rex` 只读展示工单态势与 `Worker` 输出流，MCP App 面板提供置顶审批与分账视图。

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

> 网页版架构图：[docs/assets/architecture.html](assets/architecture.html)。

```text
1. 采集入队 (Source / Trigger / Thread)
   三前台入口（agy app / agy cli / codex cli）或外部源（SourcePoller / POST /events）投递 Trigger
   -> 命中订阅时按工单状态和权限走 Fast Path（加锁 event_handled），外部写事件对运行中写单触发暂停审批
   -> 未订阅事件走 Slow Path 进入离线评估（强制入 agy-cli / codex-cli 双池）或 Router Outbox
2. 研判拆单 (ResidentRouter / Eval / Decision / Mandate / Ticket)
   双生态常驻轻量 Router 完成 Gate + Assessment 研判（明确祈使短句与按标题控制走零模型 Fast Path）
   -> 产出 accept Decision、不可变 Mandate 与带编号 Ticket（支持父子工单权限单调收敛）
   -> 前台先拿到受理状态，follow 扩权通过 escalateFollow 建新单保留原单
3. 两阶段分池派单 (Coordinator / AssignmentSupervisor / ExecutionAdmission / Worker)
   ExecutionAdmission 校验 (adapter, account, model) 持久冷却，ModelRouter 核查选配非缓存预算与任务模型路由
   -> SQLite 事务落账并写 sa_engine_effect
   -> 事务外按 ExecutionPoolKey（agy-cli / codex-cli）拉起隔离 Worker，CAS 写入 running 与 sa_worker_handle
4. 挂起交互、主动接管与双层巡检 (Attention / sa_takeover / Watchdog)
   Worker 提问/审批创建 sa_attention 并即时回投，receipt-format 统一分段清洗与快捷操作指引
   sa_takeover 支持同池保活换窗与跨体系安全迁移；[sa-input] 信封维护三态去重与崩溃日志核对
   Watchdog 结合 kern.waketime、零 LLM 异常快停（健康多文件审计豁免）与 L2 只读语义诊断
5. 统一完成验收与分级投递 (Quiescence / ModelProof / LandingGate / DeliveryLedger)
   隔离写单经 WorkspaceManager.prepareIsolatedWriteReport 与 LandingGate 双层核验提交与干净度
   -> ready Report 依次过 [1] 版本代次/线程/未决 Attention 核验 -> [2] confirmQuiescence 静默确权
   -> [3] evaluateCompletionModelProof 三级模型证明、依赖快照、子单汇聚、项目检查与 verifiedCommit 验收
   -> DeliveryLedger 校验 6 级 DeliveryProof 并逐条 SAVEPOINT 审计投递，支持 sa_read 全文找回
```

---

## 3. 核心领域概念与模块契约

系统复用 `vendor/deepseek/core/` 的五个零外部依赖内核部件（`Intake`、`Evals`、`Tickets`、`Assignments`、`Replies`）及端口契约（`Ports`）：

| 对象 / 部件 | 核心职责 | 基数与演进边界 |
|---|---|---|
| `Intake` / `Trigger` / `Thread` | 不可变外部事件按 `Thread` 序列串行归档 | `Thread 1:N Trigger`；同一 `Thread` 同时仅允许一个活跃 `Eval` |
| `Evals` / `Decision` / `Mandate` | `Gate`（来源鉴权）+ `Assessment`（语义研判）产出裁决 | `Eval -> Decision`；`accept` 为每张 `Ticket` 生成不可变 `Mandate` |
| `Tickets` / `Ticket` / `Assignment` | `Ticket` 承载需求版本、`dependencies`、父子关系与预算/模型锁定 | `Ticket 1:N Assignment`；每次重启、跨体系迁移或权限重构递增单调 `generation` |
| `Replies` / `Report` / `Attention` / `Outbox` | 结构化进展/完工结论、阻塞审批项及对外回投账本 | `Assignment -> Report / Attention`；`Outbox` 经 `DeliveryLedger` 按精确 `ChannelRef` 原路发送 |

### 3.1 `Source`、`Outbox` 与工作区隔离
- **`source:local` 内置入口**：驻留在 `Coordinator` 进程内部，将 HTTP MCP 与本地 CLI 请求标准化为 `Trigger`（映射为 `"local:<surface>"` 与 `"local-event:<workspace>"`），支持 `issue`、`ci`、`chat`、`email`、`calendar` 五类本机来源及撤回/乱序识别。
- **`Outbox` 回投、合并与分级确认**：由 [outbox-relay.ts](../src/outbox-relay.ts)、[delivery-ledger.ts](../src/delivery-ledger.ts)、[delivery-audit.ts](../src/delivery-audit.ts) 与 [receipt-format.ts](../src/receipt-format.ts) 协同：
  - `Attention` 与 `immediate` / `failed` / `needs_reconcile` 告警绕过合并延迟立即投递。
  - `formatReceiptBody` 剥离内部机器前缀、脱敏残留工作树绝对路径、消除重复标题，并在非代码块区域规范化为 `\n\n` 分段防 CommonMark 折叠，自动附带应用内快捷指引。
  - `formatCompactReceiptFooter` 将模型与有效非缓存 Token 遥测压缩为单行弱化页脚，对外默认隐藏裸 `T-` 编号与正常通过验收套话。
  - 常规进展按 `ChannelRef` 合并 2 秒；单批 `<=6` 条内联保留全文，超 6 条通过 `sa_read`（`outbox:pending` / `outbox:<id>`）按需找回。
  - `DeliveryLedger` 定义 6 级 `DeliveryProof`（`stdout_sink`、`hook_injected`、`sse_ack`、`native_turn_verified`、`foreground_rendered`、`user_read`）并校验单调升级与工作区归属，每条确认使用独立 `SAVEPOINT` 保证幂等；当前生产链路最高落盘至传输层证据（`stdout_sink` / `sse_ack` / `heartbeat`），尚未采集宿主 GUI 像素级 `foreground_rendered` / `user_read` 确认。普通客户端 5 秒、`inbox` 120 秒未确认则释放批次保持 `pending`。
- **权威租约与三态 `git worktree`**：
  - SQLite `sa_lease` 是全机目录 `AccessMode` 租约的唯一权威真源；工作区按 `(repoCommonDir, worktreePath)` 识别。提交后异步写入 `<repoCommonDir>/sa-lease.json`（非 Git 目录写入 `$SUPER_AGENT_HOME/leases/<sha256>.json`）作为只读诊断镜像。
  - `isolateWorktree` 未指定时遇同仓并发占用自动分配独立 `git worktree`（语义分支 slug + 6 位短哈希，不含 `t-\d+`）；`true` 强制隔离；`false` 冲突时排队。
  - [workspace-manager.ts](../src/workspace-manager.ts) 统一过滤指向主仓的未暂存 `node_modules` 软链（保留暂存、外链与真实文件检测），并在回收前安全解链。

### 3.2 `Router`（生态隔离常驻轻量协调器）
- **双生态槽位与 Hook 守卫**：三端默认策略为 `passthrough`。启用 `auto-route` 后，[src/hooks/](../src/hooks/)（`bin/auto-route-hook.mjs` 为薄入口）将前台纯文本发话转发至 `ResidentRouter`（[resident-router.ts](../src/resident-router.ts)）：
  - `agy-app` 与 `agy-cli` 接入 `agy-cli` 槽位（默认 `gemini-helium-low`），`codex-cli` 接入 `codex-cli` 槽位（默认 `gpt-6.2-sol` / `low`），禁止跨生态混用。
  - 默认软超时为 `13.5s`（`DEFAULT_SOFT_TIMEOUT_MS = 13_500`，相对 Hook `23.5s` 预留 `10s` 裕量），超时先返回异步受理回执并拦住前台重模型，完成后经 `Outbox` 回投；`src/router-context-cache.ts` 在轮转新会话首轮恢复最近 5 轮摘要并自动内联活跃 `DecisionMemory`。
  - 达到软轮转阈值（默认 `35` 轮或累计缓存 `1,000,000` Token）自动在回合间轮转新会话，停机排空期间对已生效操作记录 `reconciled_after_restart`。
  - `/direct <任务>` 签发 5 分钟单轮直通租约，在 `Stop` 或下轮非 `/direct` 输入时撤销；[admin-isolation.ts](../src/hooks/admin-isolation.ts) 守卫 `admin/` 与 `backups/` 隔离边界。
- **Fast Path、接管与异步受理**：明确归属且无歧义的祈使短句与按标题精确控制走零模型 Fast Path；疑问句、引用句与歧义标题交回 `Router` 澄清。`sa_takeover` 支持按 `scope: 'ticket' | 'project' | 'pool'` 接管或跨体系迁移。`sa_submit` 立即返回受理状态；`sa_follow` 遇扩权请求时保持原 `Mandate` 不变并通过 `escalateFollow` 创建新工单。
- **父子工单与 `Thread` 生命周期**：`sa_spawn_subtask`（[subtasks.ts](../src/subtasks.ts)）强制权限、交付与工作区单调收敛，父工单暂停或取消级联作用于非终态子单与内部子代理；子单全部完成后父单自动重入验收。`POST /threads/lifecycle` 管理 `trackLifecycle` 结单，`contextOnly: true` 订阅不阻塞结单。
- **三分账与召回**：分别核算 `Router` 自耗、`Worker` 池消耗（含 AGY 内部 Subagent 分项）与 `Watchdog` L2 诊断消耗（`watchdogTokenUsage`），单独记录有效非缓存 Token。`Domain.read`（`sa_read`）支持沿事件、线程、工单、分派、报告、证据与投递链式分页展开。
- **离线事件驱动**：来源允许预查且无活跃前台时，`runWatchdogTick` 自动触发只读评估；命中订阅加锁 `event_handled`，外部写事件未授权时生成 `needsApproval` 审批。

### 3.3 `Coordinator`（单守护进程、CLI 与 HTTP MCP 契约）
- **单真源账本与 `O(1)` 批量投影**：`Store` 在单一 `node:sqlite`（WAL + `FULL` 同步）库内维护聚合表、`sa_engine_effect`、`sa_engine_event`、`sa_outbox`、`sa_router_session` 及 4 张规范化索引表（`sa_ticket_index`、`sa_worker_handle`、`sa_attention`、`sa_lease`）。`Domain.projectRows` 批量预加载 Handle、待处理 `Attention` 与 `Lease`。默认按 `archiveRetentionDays: 14` 折叠超期终态工单（活跃工单恒可见，可通过 `--include-archived` 与 `sa_read` 直读）。
- **两阶段防裂脑派单**：`Store.atomic()` 外层采用 `BEGIN IMMEDIATE`、嵌套使用 `SAVEPOINT`。派单分两阶段执行：1）事务内置 `launching` 并写入 `launch_attempt_id`；2）事务外拉起 `Worker` 并落盘 `sa_worker_handle`，再以 `(assignmentId, generation, launchAttemptId)` 原子 CAS 切入 `running`。`reconcileStartup` 重启时核验 `launching` 与 `running` 的静默状态：已退出无报告的 `live_read` 自动重排，`write` / `exclusive_exec` 保留租约置 `needs_reconcile`。
- **目录布局与短路径 Socket**：`$SUPER_AGENT_HOME` 默认 `~/.local/state/super-agent/`（`0700`，含受隔离的 `admin/` 与 `backups/`）；正式配置位于 `~/.config/super-agent/settings.json`（`0600`）。`events.sock` 与 `codex.sock` 置于 `${TMPDIR:-/tmp}/sa-<uid>-<homeHash8>/`（`0700`，路径严格低于 80 字节以规避 macOS `SUN_LEN` 限制）。
- **CLI 命令分组**（参数细节与示例见[用户操作手册](USER-GUIDE.md)）：
  - 安装、运维与诊断：`daemon`、`deploy`、`doctor`、`canary`、`backup`、`report`、`install-launchd`、`install-hooks`、`watchdog`
  - 开关与前台交互：`on`、`off`、`policy`、`agy`、`codex`、`inbox`、`takeover`、`await-outbox`
  - 观察与读取：`status`、`read`、`watch`、`rex`
  - 工单、控制与审批：`submit`、`follow`、`spawn-subtask`、`pause`、`resume`、`cancel`、`approve`
  - 事件与 Worker 回调：`event`、`poll-sources`、`subscribe`、`unsubscribe`、`worker-progress`、`worker-attention`、`worker-report`
- **环回 Streamable HTTP MCP 与鉴权**：
  - 单个 `Coordinator` 在 `http://127.0.0.1:<port>` 提供服务；stdio 宿主通过 [src/bridges/](../src/bridges/)（`bin/router-mcp-bridge.mjs` 与 `bin/worker-mcp-bridge.mjs` 为薄入口，按 `mtimeMs` 缓存凭证并在 `401` 或网络错误时刷新重试）接入。
  - `/mcp` 暴露 14 个 Router 工具（含面板资源 `ui://super-agent/panel.html`），校验 `Authorization: Bearer <auth.token>`、`Host` 与本地 `Origin` 白名单。
  - `/mcp/worker` 暴露 `sa_worker_progress`、`sa_worker_attention`、`sa_worker_report` 与 `sa_worker_handback`，硬绑定短期令牌（`0600` 凭证文件传递），`generation` 终止即吊销；退回事件清除 `event_handled` 并重入评估或回投 `[事件退回待重评]`。
  - 隔离写单上报完成时，由 `Domain.prepareVerification` 在准入核验（代次、版本、未读输入、冻结状态与未决 `Attention`）通过后才调用 `WorkspaceManager.prepareIsolatedWriteReport`（[domain.ts](../src/domain.ts)）；当适配器为 `codex-app-server`（沙箱保护 `.git` 只读）且非 `missed_recovery` 时，先调用 `commitIsolatedWorktreeChanges` 校验非敏感改动并代为提交，再核验工作树干净度与相对基线的新提交。
  - 控制面与运维 HTTP 路由共 14 条（连同 `/mcp` 与 `/mcp/worker` 共 16 条）：`/healthz`、`/policy`、`/events`、`/sources/poll`、`/threads/lifecycle`、`/router/turn`、`/router/heartbeat`、`/router/foreground`、`/router/push-claim`、`/router/delivery-audit`、`/watchdog/once`、`/watchdog/explain`、`/backup` 与管理令牌门控的 `/admin/reconcile-cancel`。
  - 桌面 `agy app` 使用 `~/.gemini/antigravity`；`agy cli` Worker 隔离解析至 `~/.gemini/antigravity-cli`（独立 Worker 目录位于 `$SUPER_AGENT_HOME/agy-gemini-workers/`）。

### 3.4 `Executor`、`AssignmentSupervisor` 与双后台执行池
`Coordinator` 按 `ExecutionPoolKey`（`agy-cli` / `codex-cli`）独立核算并发配额（默认每池 `8`，`guardrails.maxExclusiveExec` 默认 `4`），并由 `ExecutionAdmission`（[execution-admission.ts](../src/execution-admission.ts)）按 `(adapter, account, model)` 持久化冷却与单次受控降级。

核心端口契约（`SurfaceKey`、`ExecutionPoolKey`、`AccessMode`、`AgentRole`、`ExecutorCapabilities`、`HostWorkerAdapter`）定义于 [src/contracts.ts](../src/contracts.ts)。

- **`AgyCliAdapter`（`agy-cli` 池）**：以独立进程组拉起 `agy acp --dangerously-skip-permissions`。默认 `useSeatbelt: false`（按真实 `seatbeltActive` 报告 `capabilities.isolation: 'seatbelt' | 'process_group'`）；仅在 Opt-In 开启内核 Seatbelt 且 macOS 存在 `sandbox-exec` 时，才注入 `ARCHIFY_CHROME_NO_SANDBOX=1` 并双重封禁受管 `socketDir`。支持 90 秒 Warm Keep-Alive、跨 chunk `429` 止损、ACP 权限兜底校验（[workspace-guard.ts](../src/workspace-guard.ts)）、`[sa-input]` 信封核对、只读补收、`agy --conversation <id>` 接管及父子 Subagent Token 归集。
- **无目录会话（`sa:no-workspace`）**：仅对 `agy-cli` 执行池开放（`codex-cli` 禁止创建或跨池接管无目录单），锁定 `live_read` 与 `local_only`，免写 `sa_lease`。
- **`CodexAppServerAdapter`（`codex-cli` 池）**：托管私有 `codex app-server`（短路径 `codex.sock`），禁用外部可写 MCP；默认依赖 Codex 内置 `workspaceWrite`/`readOnly` 沙箱与敏感路径只读映射（外层 `useHostSeatbelt` 默认 `false`，按需开启 deny-only Seatbelt），固定注入 `SA_ASSIGNMENT_ID` 与 `ARCHIFY_CHROME_NO_SANDBOX=1`。支持异步 `/bin/ps` 扫描、rollout 负缓存、`[sa-input]` 信封核对、补收、`attentionBridge` 原生审批与 `codex resume <threadId>` 接管。
- **监督与运维模块**：[assignment-supervisor.ts](../src/assignment-supervisor.ts) 统一收口适配器回调绑定、Worker 令牌签发与吊销、串行审批桥接、分泳道派单、单通道完工验收与停机排空；跨适配器进程组探测收敛至 [process-group.ts](../src/adapters/process-group.ts)。运维模块包含 [deploy.ts](../src/deploy.ts)、[backup.ts](../src/backup.ts)、[canary.ts](../src/canary.ts)、[report.ts](../src/report.ts) 与 [host-version.ts](../src/host-version.ts)。

### 3.5 `Watchdog`（休眠鲁棒、零 LLM 异常检测与 L2 只读语义诊断）
- **运行形态与豁免**：随 `Coordinator` 定时调度，并辅以 `launchd` 探活入口 `super-agent watchdog --once`。等待 `Attention`、处于 `verifying`（`parent_join`）及受冷却键影响的工单豁免超时；通过异步 `sysctl kern.waketime` 与默认 `120s` 宽限期防休眠误判。探测阶段优先调用 `probeQuiescenceOnce`（有界并发上限 `6`），再串行提交 CAS 对账。
- **零 LLM 异常检测**（[watchdog-anomaly.ts](../src/watchdog-anomaly.ts)）：
  - **自动暂停（`autoStop: true`）**：致命环境/PTY/EPERM/沙箱阻断错误（`>=2` 次，排除 `exit_code=0` 报告）、活跃推理 `>=6` 步且同类错误/拒绝重复 `>=4` 次、完全相同读取范围重复 `>=4` 次，以及无诊断钩子时连续 3 份进展与证据完全相同。命中后经 `dispatchStops` 安全停机，未静默转 `needs_reconcile` 保锁。
  - **软告警（`autoStop: false`）**：单文件无写入连续读取 `>=20` 次、高步数写单零编辑（`>=30` 步、非缓存 `>=500k` 或总 `>=4M` Token、零写调用、超 `300s` 无检查点且经 `countUserDirtyWorktreeFiles` 过滤后真实改动为 `0`），默认交 L2 语义诊断避免误杀健康多文件审计。
- **L2 只读语义诊断**：[watchdog-semantic.ts](../src/watchdog-semantic.ts) 运行只读语义裁决（全机并发 1、单工单冷却 15 分钟、同指纹上限 2 次），中/高置信度偏离仅向原窗发 1 条幂等 `[Watchdog 偏离提醒]`，消耗独立计入 `watchdogTokenUsage`。独立 CLI `watchdog --observe|--explain|--policy-apply|--policy-history|--rollback`（[independent-watchdog.ts](../src/independent-watchdog.ts)）只读查询 `/healthz` 与 SQLite。

---

## 4. 角色模型配置体系（`RoleModel`）

配置文件 `~/.config/super-agent/settings.json` 通过 [settings.ts](../src/settings.ts) 执行严格白名单与推理档位强校验（完整合法示例见[用户操作手册](USER-GUIDE.md#4-配置模型预算与仓库验收)）。

关键实现约束：
- **顶层与池配置**：允许字段与默认值见 `ALLOWED_TOP_LEVEL_KEYS` 与 `DEFAULT_HOST_ROUTING_SETTINGS`（`schemaVersion: 2`、`maxWorkers: 8`、`maxExclusiveExec: 4`、`archiveRetentionDays: 14`、`outboxRetentionDays: 7`、`routerSessionArchiveDays: 7`）。
- **池共享与 `adapter` 托管**：`agy-app` 与 `agy-cli` 共享 `pools['agy-cli']` 配置（两者同写时以 `agy-cli` 为主，缺失的 `reviewer` 或 `taskModels` 合并自 `agy-app`）。`pools.<pool>.adapter` 为系统按池托管字段，读取时强制忽略用户写入值并固定沿用 `fallback.adapter`（`agy-app`/`agy-cli → 'agy-cli'`，`codex-cli → 'codex-app-server'`）。
- **角色路由与三级模型证明**：支持 `router`、`worker`、`reviewer`、`watchdog` 与 `taskModels`（`simple | standard | complex | analysis`）。`reasoningEffort` 支持 5 档（`low | medium | high | xhigh | max`）。[model-evidence.ts](../src/model-evidence.ts) 与 [model-proof.ts](../src/model-proof.ts) 校验要求模型、配置确认与本次真实推理记录；锁定 Orchestrator 仅出现 `outer_only` / `alias_only` 时结单必拒。
- **选配非缓存预算**：硬预算熔断默认关闭；仅显式配置 `guardrails.defaultBudgetTokens` 或单工单预算时启用，按 `nonCachedTokenCount` 核算新代次净增非缓存 Token，人工 `resume` 自动推进 `budgetBaseGeneration`。
- **非撤销授权**：升级 `Policy` 或修改配置不撤销既有 `Mandate`；重入队列工单在重调度时通过 `policy.revalidate` 校验新规则。

---

## 5. 并发不变量与有序完工门禁

授权分工、生命周期与跨窗接管规则以 [ASSIGNMENT-POLICY.md](ASSIGNMENT-POLICY.md) 为准，10 个核心域的正反真值表见 [INVARIANTS-AND-BOUNDARIES.md](INVARIANTS-AND-BOUNDARIES.md)。本节仅概括关键实现流程：

- **引用读取、事件门禁与模型握手深模块**：[reference-reader.ts](../src/reference-reader.ts) 统一 15 类引用协议（含 `router-turn:`、`outbox:pending` 与 `outbox:<id>`）的鉴权与分页读取；[event-attention-gate.ts](../src/event-attention-gate.ts) 收口多义澄清、外部未授信输入隔离推进及按窗口暂缓判定（`isAttentionDeferredForChannel`）；[agy-model-session.ts](../src/adapters/agy-model-session.ts) 收口 AGY ACP 5 级会话模型握手，[model-proof.ts](../src/model-proof.ts) 通过 `reconcileRouterTurnModelStatus` 统一 `Worker`、`Router` 与 `Watchdog` 三角色运行时证明权威。
- **分层长期决策记忆**：`sa_memory`（[decision-memory.ts](../src/decision-memory.ts)）区分跨同工作区共享的 `project` 记忆（冲突保留 `conflictDiff`）与仅当前会话可见的 `session` 记忆，写入前经 `assertNoSecrets()` 强拦截。
- **有序完工门禁**：

```text
Worker 提交 ready Report（隔离写单经 prepareIsolatedWriteReport 核验干净度与相对基线新提交）
  ├─ [1] 核对 Assignment、代次、线程、轮次、版本、未投输入与未决 Attention
  ├─ [2] Executor.confirmQuiescence 核实原执行静默（未知或失联则入 needs_reconcile 保锁）
  └─ [3] 核验模型证明、依赖快照、子单完成态与工作区检查（传入 baseCommit 与 requireClean）
         └─ 全部通过后原子置 completed，释放租约与运行槽，推进下游与父工单验收
```

- **停止与核销**：`pause` 与 `cancel` 先登记意图再独立向原执行端请求停止。仍可能写入时保留租约，`needs_reconcile` 须经管理员显式核销（见[用户操作手册](USER-GUIDE.md#人工核销-needs_reconcile)）。

---

## 6. 架构溯源与上游致谢

本项目的领域模型与核心状态机衍生自 [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT License，提交 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`）及设计文章《Super-agent 设计探索》（逐章对照见[源头设计对照笔记](references/super-agent-design-exploration.md)）。

| 维度 | 上游 `dsh-superagent-prototype` | 本项目架构设计 |
|---|---|---|
| **核心词汇与状态机 (`src/core`)** | `Source`、`Trigger`、`Thread`、`Eval`、`Mandate`、`Ticket`、`Assignment`、`Executor`、`Outbox` | 沿用原生概念与 `vendor/deepseek/core` 纯状态机边界 |
| **持久化账本与事务** | 单仓 `node:sqlite` JSON 聚合与 `Outbox` | WAL + `SAVEPOINT` 单真源、`O(1)` 批量投影、两阶段派单、`DeliveryLedger` 逐条审计与先静默后门禁 |
| **控制入口与观察界面** | `@deepseek-ai/dsh` + `Cordis` + Web Panel + `tmux` | 去 DSH 化：本机三前台入口 + `ResidentRouter` + `launchd` + MCP 面板 + `super-agent rex` 观察 |
| **Worker 端口与 `RoleModel`** | 面向 `dsh-superagent-router` / `worker` 预设 | 三入口双后台执行池，配 `AssignmentSupervisor`、`ModelProof` 与 `ExecutionAdmission` |
| **仓库支持与交付通道** | 绑定单一 `github.com` 仓库与 `gh` CLI | `SQLite sa_lease` 单真源 + 只读镜像 + 三态 `worktree`（语义分支与双层提交门禁）+ 本地、`gh` 与 `tea` |
