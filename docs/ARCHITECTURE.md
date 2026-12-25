# Super Agent 架构设计说明书

Super Agent 是面向 macOS 本机多终端工作流的异步多代理协调器。系统基于 DeepSeek 开源领域内核 `vendor/deepseek/core/`（MIT）构建，统一协调三个平等的前台入口（`SurfaceKey`）——**Antigravity 桌面应用（`agy app`）**、**Antigravity 终端（`agy cli`）**与 **Codex 终端（`codex cli`）**——在 `Coordinator` 托管的双生态常驻轻量 `Router` 下，将后台执行收敛至 **AGY CLI（`agy-cli`）**与 **Codex CLI（`codex-cli`）**双执行池（`ExecutionPoolKey`），完成多仓并发拆单、工作区锁隔离、非阻塞巡检、跨体系主动接管迁移与 PR 交付。

领域核心词汇以 [GLOSSARY.md](../GLOSSARY.md) 为唯一真源，关键架构权衡见 [docs/adr/](adr/)。

---

## 1. 设计目标与刻意不做项

### 1.1 目标
1. **交互与离线事件驱动**：三前台入口默认直通（`passthrough`）。开启 `auto-route` 时，Hook 拦截前台纯文本发话转发至 `Coordinator` 托管的双生态常驻轻量 `ResidentRouter`（前台重模型零调用），明确归属的控制与答复（含按标题精确匹配）优先走程序 Fast Path。无活跃前台且无事件时零模型调用；受信来源明确允许预查时发起离线评估（命中订阅走 Fast Path，外部写事件默认需人工 `needsApproval` 审批，Slow Path 强制入双执行池）。
2. **三前台入口与双后台执行池**：保留 `agy-app`、`agy-cli`、`codex-cli` 三个平等前台入口；后台执行池由 `AgyCliAdapter`（`agy-cli`）与 `CodexAppServerAdapter`（`codex-cli`）承接，默认映射 `agy-app → agy-cli`、`agy-cli → agy-cli`、`codex-cli → codex-cli`（`agy-app` 与 `agy-cli` 共享 `agy-cli` 池配额，限流不跨体系自动转移）。支持按 `router` / `worker` / `reviewer` / `watchdog` 角色及任务复杂度配置 `RoleModel` 与单次受控降级。
3. **跨托管多仓库隔离与 PR 交付**：同一工作区语义覆盖纯本地目录、GitHub（`gh`）与自建 Gitea（`tea` CLI，未登录时读取 `~/.config/tea/config.yml` 或 `GITEA_TOKEN` 回退 REST 接口）。SQLite `sa_lease` 维护权威 `live_read` / `exclusive_exec` / `write` 三态 `AccessMode` 租约，向 `<git-common-dir>/sa-lease.json` 输出只读诊断镜像，支持三态 `git worktree` 隔离并发（标题语义分支 slug）、主仓 `node_modules` 软链过滤、`git commit` 双层门禁与防重复交付。
4. **独立进程保活与无劫持观察**：`Coordinator` 由 macOS 用户级 `launchd` 常驻保活，内置确定性异常快停、L2 只读语义巡检并辅以独立只读 `Watchdog` 探活。`super-agent rex` 驱动外部多终端复用器 `rex` 只读展示工单态势与 `Worker` 输出流，MCP App 面板提供置顶审批与分账视图。

### 1.2 刻意不做项
- 不依赖 `@deepseek-ai/dsh`、`Cordis` 或 `tmux`。
- 当前仅支持本机单实例账本与本机执行端；云端托管与跨机器协作后置。
- 不内置双审或自动返修状态机；用户需要独立审查时直接提交普通只读 `role: 'reviewer'` 工单。
- 不默认开启远端仓库 Auto-Merge，不绕过目标仓库权限、项目检查与审批守卫。

---

## 2. 架构全景图与端到端流转

![Super Agent 多端多仓协调架构](assets/architecture.svg)

> 交互式版本（支持节点检索、缩放与动效切换）：[docs/assets/architecture.html](assets/architecture.html)。

```text
1. 采集入队 (Source / Trigger / Thread)
   三前台入口（agy app / agy cli / codex cli）或外部源（SourcePoller / POST /events）投递 Trigger
   -> 命中订阅时按工单状态和权限走 Fast Path（加锁 event_handled），外部写入事件对运行中写单触发暂停审批
   -> 未订阅事件走 Slow Path 进入离线评估（强制入 agy-cli / codex-cli 双池）或 Router Outbox
2. 研判拆单 (ResidentRouter / Eval / Decision / Mandate / Ticket)
   双生态常驻轻量 Router 完成 Gate + Assessment 研判（短句/按标题控制与答复优先走零模型 Fast Path）
   -> 产出 accept Decision、不可变 Mandate 与带编号 Ticket（内部编号支持父子工单权限单调收敛）
   -> 前台先拿到受理状态，follow 扩权走 escalateFollow 建新单保留原单
3. 两阶段分池派单 (Coordinator / AssignmentSupervisor / ExecutionAdmission / Worker)
   ExecutionAdmission 校验 (adapter, account, model) 持久冷却，ModelRouter 核查选配非缓存预算与任务模型路由
   -> SQLite 事务落账并写 sa_engine_effect
   -> 事务外按 ExecutionPoolKey（agy-cli / codex-cli）拉起隔离 Worker，CAS 写入 running 与 sa_worker_handle
4. 挂起交互、主动接管与双层巡检 (Attention / sa_takeover / Watchdog)
   Worker 提问/审批创建 sa_attention 并即时回投，receipt-format 统一分段清洗与快捷操作指引
   sa_takeover 支持同池保活换窗与跨体系安全迁移；[sa-input] 信封维护三态去重与崩溃日志核对
   Watchdog 结合 kern.waketime、零 LLM 致命异常/连读空转快停（健康多文件审计豁免）与 L2 只读语义诊断
5. 统一完成验收与分级投递 (Quiescence / ModelProof / LandingGate / DeliveryLedger)
   隔离写单在 sa_worker_report 与 LandingGate 双层核验无未提交改动且相对基线存在新提交
   -> ready Report 依次过 [1] 版本代次/线程/未决 Attention 核验 -> [2] confirmQuiescence 静默确权
   -> [3] evaluateCompletionModelProof 三级模型证明、依赖快照、子单汇聚、项目检查与 verifiedCommit 验收
   -> DeliveryLedger 校验 6 级 DeliveryProof 并逐条 SAVEPOINT 审计投递，支持 sa_read 全文找回
```

---

## 3. 核心领域概念与模块契约

系统复用 `vendor/deepseek/core/` 的五个零外部依赖内核部件（`Intake`、`Evals`、`Tickets`、`Assignments`、`Replies`）及端口契约（`Ports`），核心对象基数与状态演化如下：

| 对象 / 部件 | 核心职责 | 基数与演进边界 |
|---|---|---|
| `Intake` / `Trigger` / `Thread` | 不可变外部事件按 `Thread` 序列串行归档 | `Thread 1:N Trigger`；同一 `Thread` 同时仅允许一个活跃 `Eval` |
| `Evals` / `Decision` / `Mandate` | `Gate`（来源鉴权）+ `Assessment`（语义研判）产出裁决 | `Eval -> Decision`；`accept` 为每张 `Ticket` 生成不可变 `Mandate` |
| `Tickets` / `Ticket` / `Assignment` | `Ticket` 承载需求版本、`dependencies`、父子关系与预算/模型锁定；`Assignment` 为单轮执行实例 | `Ticket 1:N Assignment`；每次重启、跨体系迁移或权限重构递增单调 `generation`（`1..k`） |
| `Replies` / `Report` / `Attention` / `Outbox` | 结构化进展/完工结论、阻塞审批项及对外回投账本 | `Assignment -> Report / Attention`；`Outbox` 经 `DeliveryLedger` 按精确 `ChannelRef` 原路发送 |

### 3.1 `Source` 与 `Channel`（内置多端入口 + 双托管交付）
- **`source:local` 内置入口**：`source:local` 驻留在 `Coordinator` 进程内部，将 HTTP MCP 与本地 CLI 请求标准化为 `Trigger`（将 `'local'` / `'local-event'` 映射为 `"local:<surface>"` 与 `"local-event:<workspace>"`）。支持 `issue`、`ci`、`chat`、`email`、`calendar` 五类本机来源及撤回/乱序识别。
- **`Outbox` 回投、2 秒合并、回执清洗与 `DeliveryLedger` 分级证据**：`sa_outbox` 实现 `ReplyStatus = 'pending' | 'sent' | 'dropped'`（及扩展 `expired`）状态，由 [OutboxRelay](../src/outbox-relay.ts)、[DeliveryLedger](../src/delivery-ledger.ts)、[DeliveryAudit](../src/delivery-audit.ts) 与 [receipt-format.ts](../src/receipt-format.ts) 协同：
  - **即时阻断通道**：`Attention` 提问/审批请求及 `immediate` / `failed` / `needs_reconcile` 告警绕过合并延迟立即投递。
  - **正文清洗、防折叠与紧凑页脚**：`formatReceiptBody` 剥离内部机器前缀、脱敏残留工作树绝对路径、消除重复标题，在非代码块区域将单换行规范化为 `\n\n` 防止 CommonMark 折叠，并自动附加应用内快捷操作指引；正常通过时省略验收套话，`formatCompactReceiptFooter` 将模型与 Token 遥测压缩为单行弱化页脚（显示有效非缓存 Token 与缓存命中率），对外默认隐藏裸 `T-` 编号与临时 worktree 路径。
  - **合并、全文找回与分级确认**：常规进展按 `ChannelRef` 合并 2 秒，发出前排除已撤回条目；单批 `<=6` 条内联保留全文，超出 6 条保留摘要并通过 `sa_read`（`outbox:pending` / `outbox:<id>`）按需找回全文与 `pendingAttention`。`DeliveryLedger` 强制校验 6 级 `DeliveryProof`（`stdout_sink`、`hook_injected`、`sse_ack`、`native_turn_verified`、`foreground_rendered`、`user_read`），禁止越级伪造与跨工作区确认，每条确认使用独立 `SAVEPOINT` 隔离审计记录并保证幂等。普通客户端 5 秒、`inbox` 120 秒未确认则释放批次保持 `pending`。
- **`Channel`、单真源租约与 `git worktree` 生命周期**：
  - Git 分支与 PR 交付封装 `gh`（GitHub）与 `tea` CLI（Gitea 未登录时读取 `~/.config/tea/config.yml` 或 `GITEA_TOKEN` 回退 REST 接口）。
  - **权威 `AccessMode` 租约与只读镜像**：SQLite `sa_lease` 表是全机目录 `AccessMode` 租约的唯一权威真源。工作区按 `(repoCommonDir, worktreePath)` 识别，`repoCommonDir` 通过 `git rev-parse --git-common-dir` 解析。提交后异步向 `<repoCommonDir>/sa-lease.json`（非 Git 目录向 `$SUPER_AGENT_HOME/leases/<sha256>.json`）写入只读诊断镜像。
  - **三态独立工作树、语义分支与 `node_modules` 软链过滤**：`isolateWorktree` 未指定时，遇同仓并发占用（含 `live_read`、`exclusive_exec`、`write`）自动分配独立 `git worktree`（默认分支采用标题语义 slug + 6 位短哈希，不拼入 `t-\d+`）；`true` 强制隔离；`false` 禁止自动隔离并在冲突时排队。工作树复用主仓 `node_modules` 软链时，[workspace-manager.ts](../src/workspace-manager.ts) 统一过滤指向主仓的未暂存 `node_modules` 软链（保留暂存、外链与真实文件检测），导出 `countUserDirtyWorktreeFiles` 供 `Watchdog` 复用，并在回收前安全解链。

### 3.2 `Router`（生态隔离常驻轻量协调器与离线事件驱动双通路）
- **双生态常驻轻量 `Router` 与 Hook 守卫**：三端缺省策略为 `passthrough`。启用 `auto-route` 后，[src/hooks/](../src/hooks/)（`bin/auto-route-hook.mjs` 为薄入口）拦截前台纯文本发话转发至 `Coordinator` 托管的 `ResidentRouter`（[resident-router.ts](../src/resident-router.ts)，前台重模型零调用）：`agy-app` 与 `agy-cli` 仅接入 `agy-cli` 槽位（默认 `gemini-helium-low`），`codex-cli` 仅接入 `codex-cli` 槽位（默认 `gpt-6.2-sol` / `low`），禁止跨生态混用。默认软超时 `12s`，超时先返回异步受理回执并拦住前台重模型，完成后经 `Outbox` 主动回投；达到软轮转阈值（默认 `35` 轮或累计缓存 `1,000,000` Token）自动回合间轮转，停机排空期间对已生效操作记录 `reconciled_after_restart`。`/direct <任务>` 签发 5 分钟单轮直通租约，在 `Stop` 或下轮非 `/direct` 输入时撤销；[admin-isolation.ts](../src/hooks/admin-isolation.ts) 守卫 `admin/` 与 `backups/` 隔离边界并支持非 Worker 清理受管 worktree。
- **Fast Path 意图识别、接管与跨体系迁移**：明确归属且无歧义的祈使短句、按工单标题精确控制（`resolveFastControlTarget`）及答复走零模型 Fast Path；疑问句、引用句与歧义标题交回 `Router` 澄清。`sa_takeover` / `takeover` / `/router/foreground` 支持按 `scope: 'ticket' | 'project' | 'pool'` 主动接管：同池换窗保留健康执行并迁移未消费回执（在途旧 `ackId` 过期失效）；跨体系接管经统一停止屏障与静默确认后迁移至目标执行池（`waiting` 未知静默、适配器缺失或停机失败均入 `needs_reconcile` 保锁，父单 `foregroundRevision` 过期或停机失败级联阻断子单迁移，`cancel_requested`/`pause_requested` 迁移后不复活）。
- **异步受理与扩权不可变**：`sa_submit` 立即返回受理状态。`super-agent agy` / `super-agent codex` 薄包装器与 AGY App `/router/push-claim` 空闲推送在原窗主动呈现结果，仅在明确要求同步等待时使用 `sa_wait`。`sa_follow` 遇到扩权请求时保持原 `Mandate` 不变，通过 `escalateFollow` 创建新工单并保留原单与证据。
- **父子工单与 `Thread` 生命周期**：`sa_spawn_subtask`（[subtasks.ts](../src/subtasks.ts)）派生子工单时强制权限、交付与工作区单调收敛，并持久化继承 `allowSubagents`、`lastStopReason` 与 `budgetBaseGeneration`；父工单暂停或取消级联作用于非终态子工单与内部子代理。子工单全部完成后，`runDispatchTick` 自动将父工单重入验收。`POST /threads/lifecycle` 显式管理 `trackLifecycle` 线程结单，`contextOnly: true` 订阅不阻塞结单。
- **三分账与有效非缓存 Token**：会话级分账扣除历史基线，分别统计 `Router` 自耗、`Worker` 池消耗（含 AGY 内部 Subagent 分项）与 `Watchdog` L2 诊断消耗（`watchdogTokenUsage`），并通过 `computeEffectiveTokens` 与 `nonCachedTokenCount` 单独核算净增有效非缓存 Token。
- **离线事件驱动**：无事件期间零模型调用；来源明确允许预查、目录有效且无活跃前台时，`runWatchdogTick` 自动触发只读评估（Fast Path 加锁 `event_handled` 防前台重复建单；外部写入事件无人工授权时生成 `needsApproval` 审批，运行中写单收到外部 Thread 事件触发 `pause_requested` + `event-approval`；Slow Path 强制入 `agy-cli` / `codex-cli` 双执行池，评估限流退回时保留原事件不标 `event_handled`）。
- **紧凑 `Inline & Spill` 与链式召回**：`Domain.read(ref, { offset, limit })`（`sa_read`）支持按 `Event → Thread → Ticket → Assignment → Report → Evidence → Delivery` 链式分页展开，同时支持 `outbox:pending`、`outbox:<id>`、`checkpoint:<id>`、`delivery:<id>` 全文找回。控制面与 Worker 回调工具均使用 `TicketSummaryView` / `compactTicketForRouter` 省略长 `instructions` 原文。

### 3.3 `Coordinator`（单守护进程、`SAVEPOINT` 收敛与 HTTP MCP 安全契约）
- **单真源账本与 O(1) 批量投影**：`Store` 在单一 `node:sqlite`（WAL + `FULL` 同步）库内维护 `sa_aggregate`、`sa_trigger_thread`、`sa_engine_effect`、`sa_engine_event`、`sa_outbox`、`sa_router_session` 与 4 张规范化索引表：
  - `sa_ticket_index`：承载 `surface`、`pool_key`、`status`、`access_mode`、`requirements_version`、`isolation_mode` 与依赖关系索引；
  - `sa_worker_handle`：持久化 `(ticket_id, assignment_id, generation)`、外部句柄、`pid`/`pgid`、`launch_attempt_id` 及 `sa_worker_handle_host_session` 索引；
  - `sa_attention`：原生提问与安全审批表（`pending | resolved | expired | withdrawn`）；
  - `sa_lease`：`repo_common_dir`、`worktree_path`、`ticket_id`、`assignment_id`、`mode` 唯一目录租约表。
  - `Domain.projectRows` 批量预加载 Handle、待处理 `Attention` 与 `Lease`，保持 `O(1)` SQLite 查询；`queryTicketRows` 默认按 `archiveRetentionDays`（默认 `14` 天）折叠超期终态工单（活跃工单恒可见，可通过 `--include-archived` 与 `sa_read` 直读）；`EventStreamServer` 在无订阅者时通过 `advanceSeq()` 跳过快照组装。
- **`Store.atomic()` 与两阶段防裂脑派单**：
  - `Store.atomic()` 外层采用 `BEGIN IMMEDIATE`、嵌套层使用 `SAVEPOINT`，异常分支检查 SQLite `db.isInTransaction` 后再回滚。
  - 派单严格遵循两阶段异步调度：1) 事务内将 `Assignment` 置 `launching` 并写入 `launch_attempt_id`；2) 事务外调用 `HostWorkerAdapter.startAssignment` 并落盘 `sa_worker_handle`；3) 以 `(assignmentId, generation, launchAttemptId)` 原子 CAS 切入 `running` 并删除 `sa_engine_effect('launch')`。守护进程重启恢复（`reconcileStartup`）同时核验 `launching` 与 `running` 工单的 `probeQuiescenceOnce` 静默状态：对已退出无报告的 `live_read` 工单自动重排，`write`/`exclusive_exec` 工单保留租约置 `needs_reconcile`，若有可接受漏报则先经 `verifyMissedResult` 验收。
- **本机目录布局、`SUN_LEN` 短路径 Socket 与统一 CLI**：
  - `$SUPER_AGENT_HOME` 默认 `~/.local/state/super-agent/`（`0700`，内含受隔离的 `admin/` 与 `backups/`）；正式配置位于 `~/.config/super-agent/settings.json`（`0600`），独立测试实例自动回退到 `$SUPER_AGENT_HOME/settings.json`。
  - `events.sock` 与 `codex.sock` 统一置于 `${TMPDIR:-/tmp}/sa-<uid>-<homeHash8>/`（`0700`，路径严格低于 80 字节，规避 macOS 104 字节 `SUN_LEN` 限制）。
  - 主命令固定为 `super-agent`，当前子命令覆盖：`daemon`、`deploy`（含 `--canary` 与 `rollback`）、`doctor`、`report`、`canary`、`backup`、`install-launchd`、`install-hooks`、`on|off|policy`、`watchdog`（含 `--once`、`--observe`、`--explain`、`--policy-apply`、`--policy-history`、`--rollback`）、`status`（含 `--all`、`--include-archived`、`DaemonBuildInfo` 与 `versionSkew`）、`submit`、`follow`、`read`、`pause|cancel|resume`、`approve`（含 `--once-approval`）、`takeover`（含 `--scope`）、`inbox`、`agy`、`codex`、`spawn-subtask`、`event`、`poll-sources`、`subscribe|unsubscribe`、`await-outbox`、`watch`、`rex` 与 `worker-progress|worker-attention|worker-report`。
- **环回 Streamable HTTP MCP 拓扑、桥接与鉴权规则**：
  - **单进程服务与多路复用桥接**：由 `launchd` 保活单个 `Coordinator` 进程，在 `http://127.0.0.1:<port>` 提供 Streamable HTTP MCP；URL 直连宿主直接接入，stdio 宿主通过 [src/bridges/](../src/bridges/)（`bin/router-mcp-bridge.mjs` 与 `bin/worker-mcp-bridge.mjs` 为薄入口，按 `mtimeMs` 缓存 `daemon.json` 与 `auth.token`，401 或网络错误主动失效重试）转发并支持 `notifications/cancelled` 并发取消。
  - **双端点分权、17 个 MCP 工具与 16 个 HTTP 路由**：
    - `/mcp`（14 个 Router 工具）：`sa_memory`、`sa_submit`、`sa_follow`、`sa_subscribe`、`sa_status`、`sa_read`、`sa_spawn_subtask`、`sa_control`、`sa_takeover`、`sa_resolve_attention`、`sa_diagnose`、`sa_wait`、`sa_policy`、`sa_open_panel` 及面板资源 `ui://super-agent/panel.html`，强制校验 `Authorization: Bearer <auth.token>`、`Host === 127.0.0.1:<port>` 与本地 `Origin` 白名单。
    - `/mcp/worker`（3 个 Worker 工具）：仅暴露 `sa_worker_progress`、`sa_worker_attention`、`sa_worker_report`（支持 `checkpoint`），硬绑定 `(ticketId, assignmentId, generation)` 短期令牌（通过 `0600` 凭证文件传递），`generation` 终止即吊销。对隔离写单，`sa_worker_report({ accepted: true })` 前置拦截脏工作树与零新提交；对于 `codex-app-server`（其 `workspace-write` 沙箱保护 `.git` 只读），由沙箱外 Coordinator `WorkspaceManager.commitIsolatedWorktreeChanges` 校验非敏感改动并代为生成本地提交后再通过双层门禁。
    - 控制面与运维 HTTP 路由（14 条，连同 `/mcp` 与 `/mcp/worker` 共 16 条）：`/healthz`（含 `buildInfo` 与 `hostCompatibility`）、`/policy`、`/events`、`/sources/poll`、`/threads/lifecycle`、`/router/turn`、`/router/heartbeat`、`/router/foreground`、`/router/push-claim`、`/router/delivery-audit`、`/watchdog/once`、`/watchdog/explain`、`/backup` 与管理令牌门控的 `/admin/reconcile-cancel`。
  - **会话绑定与同 UID 边界**：`ChannelRef` 绑定 `{ source: "local:<surface>", thread: "<clientSessionId>", address: { surface, clientSessionId, workspace } }`，守护重启返回 HTTP `404` 触发重握防串台。`admin/admin.token` 与 `auth.token` 物理隔离；共享同 UID 的本地进程处于同一用户安全域内。
  - **AGY 桌面与 CLI 数据目录隔离**：桌面 `agy app` 使用 `~/.gemini/antigravity`；`agy cli` `Worker` 固定传入 `--gemini-dir .gemini --app-data-dir antigravity-cli` 并保底非空 `HOME`，稳定解析至 `~/.gemini/antigravity-cli`。

### 3.4 `Executor`、`AssignmentSupervisor` 与双后台执行池
`Coordinator` 按映射后的 `ExecutionPoolKey`（`agy-cli` / `codex-cli`）独立核算配额（默认每池 `8`，`agy-app` 与 `agy-cli` 前台共享 `agy-cli` 池上限），单池满载不阻塞另一执行池，统一施加 `guardrails.maxExclusiveExec`（默认 `4`）与 `ExecutionAdmission`（[execution-admission.ts](../src/execution-admission.ts)）持久化准入控制：
- **持久化准入与受控降级**：按 `(adapter, account, model)` 键持久化长配额冷却（解析 `Resets in ...` / `Retry-After`），跨重启保留冷却不盲目重拉；在有效额度证据下每单最多降级 1 次备用模型并记录遥测；Watchdog 仅豁免受冷却键影响的工单，不冻结同池其他健康工单。

```ts
export type SurfaceKey = "agy-app" | "agy-cli" | "codex-cli";
export type ExecutionPoolKey = "agy-cli" | "codex-cli";
export type AccessMode = "live_read" | "exclusive_exec" | "write";
export type AgentRole = "router" | "worker" | "reviewer" | "watchdog";

export interface ExecutorCapabilities {
  readonly canSteerInFlight: boolean;
  readonly canDeliverWhenIdle: boolean;
  readonly canStopHard: boolean;
  readonly canResume: boolean;
  readonly canCollectMissedResult: boolean;
  readonly supportsAttentionBridge: boolean;
  readonly isolation: "seatbelt" | "process_group" | "app_policy" | "none";
  readonly canEnforceReadOnly?: boolean;
}

export interface HostWorkerAdapter {
  readonly adapter: AdapterKind;
  readonly capabilities?: ExecutorCapabilities;
  startAssignment(ctx: LaunchContext, roleModel: RoleModel): Promise<WorkerHandle>;
  deliverInput(handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck>;
  requestStop(handle: WorkerHandle, reason: string): Promise<void>;
  probeQuiescenceOnce?(handle: WorkerHandle, options?: QuiescenceProbeOptions): Promise<QuiescenceState>;
  tryRecoverPrematureIdle?(handle: WorkerHandle): { readonly recovered: boolean; readonly reason: string };
  confirmQuiescence(handle: WorkerHandle, options?: QuiescenceProbeOptions): Promise<QuiescenceState>;
  checkInputInHistory?(handle: WorkerHandle, input: WorkerInput): Promise<"found" | "missing" | "unknown"> | "found" | "missing" | "unknown";
  collectMissedResult?(handle: WorkerHandle, context: {
    readonly ticketId: string; readonly accessMode: AccessMode;
    readonly gitDeliveryMode: GitDeliveryMode; readonly workspaceDir: string;
  }): Promise<MissedResultCandidate | null> | MissedResultCandidate | null;
  resumeSession?(handle: WorkerHandle): Promise<{ readonly resumed: boolean; readonly reason?: string }>;
  verifyRuntimeModelEvidence?(handle: WorkerHandle): {
    readonly ok: boolean; readonly mismatch: boolean; readonly unconfirmed: boolean;
    readonly confirmedModel: string | null; readonly confirmedReasoningEffort?: ReasoningEffort | null;
    readonly reasoningConfirmed?: boolean; readonly reasoningMismatch?: boolean;
    readonly evidenceSource: ModelEvidenceSource | null; readonly evidenceAt: string | null;
    readonly runtimeVerified?: boolean; readonly orchestratorProof?: OrchestratorModelProof | null;
    readonly reason?: string;
  };
  setAsyncEventCallback?(cb: (event: WorkerAsyncEvent) => void): void;
}
```

- **`AgyCliAdapter`（`agy-cli` 执行池，承接 `agy-app` 与 `agy-cli` 入口）**：以独立进程组（`detached: true`）拉起 `agy acp --dangerously-skip-permissions`（Turbo 模式），默认 `useSeatbelt: false`（按真实 `seatbeltActive` 报告 `capabilities.isolation: 'seatbelt' | 'process_group'`，保留 Opt-In Seatbelt 并对 Chromium 临时目录放行、对受管 `socketDir` 双重封禁，且注入 `ARCHIFY_CHROME_NO_SANDBOX=1`）。提示词内联 `sa_worker_*` 参数速查，并在 Git 写模式下要求完工前完成本地 `git commit`（禁 `git add -A` 与 `git push`）。支持 90 秒 Warm Keep-Alive 复用同进程热投递、跨 chunk 流式 `429` 止损、ACP 权限兜底校验（[workspace-guard.ts](../src/workspace-guard.ts) 对 `.git` 与敏感路径 fail-closed 拒绝）、`[sa-input]` 信封日志核对（[input-evidence.ts](../src/input-evidence.ts)）、只读 `collectMissedResult` 补收、`agy --conversation <id>` 接管及真实 `agy-transcript` 父子 Subagent Token 归集。
- **无目录会话（`sa:no-workspace`）边界**：仅对 `agy-cli` 执行池开放（覆盖 `agy-app` 与 `agy-cli` 前台入口，`codex-cli` 禁止创建及跨池接管无目录单），恒锁定 `live_read` 与 `local_only`，免写 `sa_lease` 真并发执行，双向禁止与物理目录工单跨作用域依赖。
- **`CodexAppServerAdapter`（`codex-cli` 执行池）**：托管私有 `codex app-server`（短路径 `codex.sock`），禁用外部可写 MCP 并通过 `mcpServerStatus/list` 断言；默认启用宿主级 deny-only Seatbelt（[seatbelt.ts](../src/adapters/seatbelt.ts)）与 per-assignment 沙箱（阻断读取 `auth.token`/`admin/` 与写入 `direct-turns` 等守护状态目录）并注入 `SA_ASSIGNMENT_ID` 与 `ARCHIFY_CHROME_NO_SANDBOX=1`；内联 Worker 工具速查与 Git 写模式本地提交要求；采用异步 `/bin/ps` 扫描（100ms 共享快照）与 `codex-transcript` 15s TTL 负缓存，支持 `[sa-input]` 信封日志核对、只读/结构化 `collectMissedResult` 补收、`attentionBridge` 原生审批与 `codex resume <threadId>` 接管。
- **执行监督深模块与共享进程组扫描**：[AssignmentSupervisor](../src/assignment-supervisor.ts) 在 `Executor` 接缝处统一收口适配器回调绑定、Worker Token 签发与吊销、`nativeRequests` 串行审批桥接、按池分泳道派单、异步事件/429 退避、单通道完工验证（`submitWorkerReport` / `verifyResult` / `checkPendingResults`）及停机排空，使 `CoordinatorServer`（[http-mcp.ts](../src/http-mcp.ts)）保持纯净的 HTTP/MCP 传输与会话层。跨适配器复用的进程组存活探测与 `SA_ASSIGNMENT_ID` 扫描收敛至 [process-group.ts](../src/adapters/process-group.ts)，并通过 `QuiescenceProbeOptions.forVerification` 取代反向回调环。
- **运维、金丝雀与宿主兼容模块**：[deploy.ts](../src/deploy.ts)（独立发布目录切换与失败回滚）、[backup.ts](../src/backup.ts)（一致性备份与完整性核验）、[canary.ts](../src/canary.ts)（隔离 3 单金丝雀与 `doctor` 诊断）、[report.ts](../src/report.ts)（排除金丝雀污染的只读指标统计）与 [host-version.ts](../src/host-version.ts)（AGY 版本兼容窗口探测）。

### 3.5 `Watchdog`（休眠鲁棒、零 LLM 异常快停与 L2 只读语义诊断）
- **运行形态与精准豁免**：随 `Coordinator` 定时调度运行，并辅以 `launchd` 探活入口 `super-agent watchdog --once`；等待 `Attention`、处于 `verifying`（`parent_join`）及受 `ExecutionAdmission` 冷却键影响的工单豁免超时，长任务定期上报 `checkpoint` 保持活跃不断判。
- **异步唤醒感知与非阻塞并发巡检**：通过异步 `readMacOsWakeTimeMsAsync`（`sysctl kern.waketime`）与持久化单调偏移识别休眠唤醒，叠加默认 `120s` 宽限期；探测阶段优先调用 `adapter.probeQuiescenceOnce` 并以有界并发（上限 `6`）执行，探测完成后按序串行提交 CAS 对账。
- **零 LLM 确定性异常快停与健康审计豁免**：[watchdog-anomaly.ts](../src/watchdog-anomaly.ts) 在不调用模型的前提下监测真实转录（排除 `exit_code=0` 误判，支持 Codex `custom_tool_call`）：对致命环境/PTY/EPERM/沙箱错误（`>=2` 次）、高频同类错误打转（`>=6` 步且 `>=4` 次重复）、同读取范围重复（`>=4` 次）与单文件无写入连读（`>=20` 次）即时 `autoStop` 自动暂停，经 `dispatchStops` 安全停机（未静默转 `needs_reconcile` 保锁，写单在提示中附带工作树未提交改动数）。写单零编辑规则区分非缓存 Token（`>=500k` 或总 `>=4M`、`>=30` 步、`>=300s` 且经 `countUserDirtyWorktreeFiles` 过滤 `node_modules` 软链后真实改动数为 0），默认 `autoStop: false` 交语义诊断，避免误杀健康的多文件审计任务。
- **L2 只读语义诊断与独立诊断 CLI**：[watchdog-semantic.ts](../src/watchdog-semantic.ts) 对疑似偏离（重复进展、转录打转、长时无检查点）运行只读语义裁决（全机并发 1、单工单冷却 15 分钟、同指纹上限 2 次；明确将健康多文件审计判为 `on_track`），中/高置信度偏离仅向原窗发 1 条幂等 `[Watchdog 偏离提醒]` 且不自动改代码或停单；其真实消耗按记录 ID 去重计入 `watchdogTokenUsage`。独立 CLI `watchdog --observe|--explain|--policy-apply|--policy-history|--rollback`（[independent-watchdog.ts](../src/independent-watchdog.ts)）与 `GET /watchdog/explain` 只读查询 `/healthz` 与 SQLite，支持策略版本化审计与回滚。

---

## 4. 角色模型配置体系（`RoleModel`）

配置文件 `~/.config/super-agent/settings.json` 通过 [settings.ts](../src/settings.ts) 执行字段白名单与推理档位强校验（杜绝非法字段静默退回 `null`）。模型默认继承宿主。`verification` 以绝对目录为键，每条命令是可执行文件和参数构成的数组，执行目录跟随实际工作树。

```ts
export interface RoleModel {
  readonly provider?: string;
  readonly model: string | null;
  readonly reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max";
  readonly fallbacks?: readonly RoleModel[];
  readonly orchestrator?: RoleOrchestratorConfig;
  readonly resolvedOrchestrator?: ResolvedOrchestratorSnapshot;
}

export interface SurfacePoolConfig {
  readonly maxWorkers: number;              // 默认 8
  readonly adapter: "agy-app" | "agy-cli" | "codex-app-server";
  readonly account?: string;
  readonly roles: {
    readonly router: RoleModel;             // 生态默认轻量模型
    readonly worker: RoleModel;             // 执行模型
    readonly reviewer?: RoleModel;          // 可选只读审查模型
    readonly watchdog: RoleModel;           // L2 只读诊断模型
  };
  readonly taskModels?: TaskModelPolicy;    // simple / standard / complex / analysis
}

export interface HostRoutingSettings {
  readonly schemaVersion: number;           // 默认 2
  readonly listenPort?: number;
  readonly defaultSurface: PoolKey;
  readonly routerHost?: ExecutionPoolKey;
  readonly routing: "same-surface";
  readonly guardrails: {
    readonly maxExclusiveExec: number;      // 默认 4
    readonly defaultBudgetTokens?: number;  // 选配，默认不设硬上限
    readonly defaultMaxDurationMs?: number; // 选配，默认不设硬上限
    readonly defaultMaxSteps?: number;      // 选配，默认不设硬上限
  };
  readonly archiveRetentionDays?: number;   // 默认 14（0 表示不折叠）
  readonly outboxRetentionDays?: number;    // 默认 7
  readonly routerSessionArchiveDays?: number; // 默认 7
  readonly gitea?: { readonly baseUrl?: string };
  readonly diagnoseStalls?: boolean;
  readonly verification?: Readonly<Record<string, readonly (readonly string[])[]>>;
  readonly sources?: SourcePollerConfig;
  readonly pools: Record<PoolKey, SurfacePoolConfig>;
}
```

- **默认执行池与模型证明**：`DEFAULT_HOST_ROUTING_SETTINGS` 中 `pools['agy-app'].adapter` 与 `pools['agy-cli'].adapter` 均为 `'agy-cli'`，`pools['codex-cli'].adapter` 为 `'codex-app-server'`。[model-evidence.ts](../src/model-evidence.ts) 与 [model-proof.ts](../src/model-proof.ts) 执行模型名与独立推理档位一致性校验、三级模型证明链（要求模型 → 配置确认 → 本次真实推理记录）及锁定 Orchestrator 子模型证明（`outer_only` / `alias_only` 结单必拒）。
- **四角色路由与选配非缓存预算**：`ModelRouter`（[model-router.ts](../src/model-router.ts)）按角色、任务复杂度（`taskModels`）与显式预算选择模型。硬预算熔断默认关闭（避免高缓存命中长任务被误杀）；仅在工单或 `settings.json` 显式配置时启用，并按 `nonCachedTokenCount` 核算新代次（`generation > budgetBaseGeneration`）净增非缓存 Token，人工 `resume` 自动推进 `budgetBaseGeneration` 防止恢复秒停；`rate_limit` 时仅在同池独立额度与有效证据下触发单次受控降级，不跨体系转移。
- **跨池 `Reviewer`**：仅当建单显式传入 `role: "reviewer"`（`accessMode: "live_read"`）与有效执行池 `targetPool`（`agy-cli` 或 `codex-cli`）时才进入指定执行池。
- **非撤销授权与策略重验**：升级 `Policy` 或修改配置不撤销有效执行期 `Mandate`；`queued` 或 `resume` 重入队列的工单在重调度时通过 `policy.revalidate` 校验新规则。单次任务交付策略 `gitDeliveryMode`（`local_only | push_pr | auto_merge_authorized`）存储于 `sa_ticket_index`。

---

## 5. 并发不变量、前台边界与有序完工门禁

### 5.1 前台、来源、记忆与本机边界
- **前台接管**：`/router/foreground` 校验账号、工作区与工单前台版本；接管在一个事务中更新当前会话、版本、转交历史和待投消息，撤销旧批次确认。
- **主动回报**：`inbox` 在忙时延后普通结果，Attention 等紧急消息优先处理。AGY App 空闲窗口通过 `/router/push-claim` 一次性校验替换渲染；AGY CLI / Codex CLI 经 `super-agent agy` / `super-agent codex` 在空闲原终端实时回投。受控 Codex 模式在起轮前核对实际目录、线程和空闲状态，看到对应完成轮和公开回答后才经 `DeliveryLedger` 确认。
- **本机来源**：`sources.enabled` 与 `sources.local` 指定允许的范围，`super-agent event --input <文件或->` 每次导入一条 JSON（`issue`/`ci`/`chat`/`email`/`calendar`），`local-source.ts` 经 `PrivacyGuard` 对报告草稿自动脱敏并处理撤回重放。
- **分层长期决策记忆**：`sa_memory`（[decision-memory.ts](../src/decision-memory.ts)）支持 `scope: 'project' | 'session'`：`project` 决定跨同工作区入口共享并在跨入口更正时保留 `conflictDiff` 供人工核对；`session` 仅当前会话可见，绝不向 `Worker` 提示词注入无关私聊或私有笔记。支持 `record`、`correct`、`revoke`、`propose`、`confirm`、`forget`、`recall`、`history`，写入前经 `assertNoSecrets()` 强拦截。
- **本机单实例边界**：当前仅支持本机单实例协调与交付；跨机器协作后置。

### 5.2 有序完工门禁

```text
Worker 提交 ready Report（隔离写单前置检查无未提交改动且存在相对基线的新提交）
  ├─ [1] 核对 Assignment、代次、线程、轮次、版本、未投输入与未决 Attention
  │      ├─ 不匹配时留存过期证据，保留占用
  │      └─ 匹配时保存候选报告并转入 verifying
  ├─ [2] Executor.confirmQuiescence 核实原执行状态
  │      ├─ 已知原生执行轮仍在进行时保留候选，待巡检续验
  │      └─ 缺适配器、证据冲突或无法确认退出时进入 needs_reconcile
  └─ [3] 按执行代次验收：模型证明、依赖快照、子单完成态与工作区检查（传入 baseCommit 与 requireClean）
         ├─ 指定精确模型/档位缺乏本次真实推理记录（或锁定 Orchestrator 仅 outer_only/alias_only）：置 failed + model_unconfirmed，不自动重跑
         ├─ 依赖变更、必需检查失败或必要子单未完：阻断交付等待返修或子单完成
         ├─ 远端交付前核对授权与 verifiedCommit（含 worktree 提交并过滤受管 node_modules 软链），防重复建 PR
         └─ 通过后原子置 completed，释放租约与运行槽，推进下游及父工单验收
```

- **执行与租约**：等待人工答复时，只要原执行仍活跃，就保留运行槽和租约。Codex 原生审批通过 `attentionBridge` 答复原请求，断线时撤回。AGY CLI 在原进程确认退出后可将答复带入下一代，并通过 `[sa-input]` 信封核对 `found | missing | unknown` 防重发。
- **停止与核对**：`pause` 和 `cancel` 先登记意图，再独立向原执行端请求停止。启动中取消也要等到取得句柄并确认退出。仍可能写入时保留租约，`needs_reconcile` 不能通过普通暂停、恢复或降级绕过。

---

## 6. 架构溯源与上游致谢

本项目的领域模型、核心状态机与多角色理念衍生自 [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT License，提交 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`）及设计文章《Super-agent 设计探索》（逐章对照见 [源头设计对照笔记](references/super-agent-design-exploration.md)）。

| 维度 | 上游 `dsh-superagent-prototype` | 本项目架构设计 |
|---|---|---|
| **核心词汇与状态机 (`src/core`)** | `Source`、`Trigger`、`Thread`、`Eval`、`Mandate`、`Ticket`、`Assignment`、`Executor`、`Outbox` | 100% 沿用原生概念与 `vendor/deepseek/core` 纯状态机边界 |
| **持久化账本与事务** | 单仓 `node:sqlite` JSON 聚合与 `Outbox` | WAL + `SAVEPOINT` 收敛单真源、`O(1)` 批量投影、两阶段派单、`DeliveryLedger` 逐条审计隔离与先静默后门禁 |
| **控制入口与观察界面** | `@deepseek-ai/dsh` + `Cordis` + Web Panel + `tmux` | 去 DSH 化：本机三前台入口（`agy app` / `agy cli` / `codex cli`）+ `ResidentRouter` + `launchd` + MCP 面板 + `super-agent rex` 观察 |
| **Worker 端口与 `RoleModel`** | 面向 `dsh-superagent-router` / `worker` 预设 | 三入口双后台执行池：`AgyCliAdapter`（承接 `agy-app` 与 `agy-cli`）与 `CodexAppServerAdapter`，配 `AssignmentSupervisor`、`ModelProof` 与 `ExecutionAdmission` |
| **仓库支持与交付通道** | 绑定单一 `github.com` 仓库与 `gh` CLI | `SQLite sa_lease` 单一真源 + `<git-common-dir>/sa-lease.json` 只读镜像 + 三态 `worktree`（语义分支与双层提交门禁）+ 模型证明与有序完工门禁，覆盖本地、`gh` 与 `tea` |
