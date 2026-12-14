# Super Agent 架构设计说明书

Super Agent 是面向 macOS 本机多终端工作流的异步多代理协调器。系统基于 DeepSeek 开源领域内核 `vendor/deepseek/core/`（MIT）构建，统一协调三个本地入口——**Antigravity 桌面应用（`agy app`）**、**Antigravity 终端（`agy cli`）**与 **Codex 终端（`codex cli`）**——在只读 `Router` 主控入口与单个常驻 `Coordinator` 守护进程下完成多仓并发拆单、工作区锁隔离、非阻塞巡检与 PR 交付。

领域核心词汇以 [GLOSSARY.md](../GLOSSARY.md) 为唯一真源，关键架构权衡见 [docs/adr/](adr/)。

---

## 1. 设计目标与刻意不做项

### 1.1 目标
1. **交互与外部事件**：三端默认直通（`passthrough`）。显式开启 `auto-route` 时，前台作为只读 `Router` 通过 `/mcp` 拆单。没有活跃前台时，只有明确允许预查的事件可发起只读评估。
2. **三端一一对口 `Worker` 与独立并发池**：在同一 `Executor` 端口下提供 `AgyAppAdapter`（`agy app`）、`AgyCliAdapter`（`agy cli`）与 `CodexAppServerAdapter`（`codex cli`）三个实现。各端维护独立并发池（开源默认每池 `8`，多核本机可配 `10 / 10 / 10`），互不饿死，并支持按 `router` / `worker` / `reviewer` / `watchdog` 角色配置 `RoleModel` 与受控降级。
3. **跨托管多仓库隔离与 PR 交付**：同一工作区语义覆盖纯本地目录、GitHub（`gh`）与自建 Gitea（`tea` CLI，未登录时读取 `~/.config/tea/config.yml` 或 `GITEA_TOKEN` 回退 REST 接口）。SQLite `sa_lease` 维护权威 `live_read` / `exclusive_exec` / `write` 三态 `AccessMode` 租约，向 `<git-common-dir>/sa-lease.json` 输出只读诊断镜像，并支持可选 `git worktree` 隔离并发。
4. **独立进程保活与无劫持观察**：`Coordinator` 由 macOS 用户级 `launchd` 常驻保活（内置确定性巡检并辅以 `launchd` 轻量只读 `Watchdog` 探活）。`super-agent rex` 驱动外部多终端复用器 `rex` 作为只读观察窗展示工单态势与 `Worker` 输出流，替代易与输入法冲突的薄 PTY 包装器与 `tmux`。

### 1.2 刻意不做项
- 不依赖 `@deepseek-ai/dsh`、`Cordis` 或 `tmux`。
- 这一阶段使用本机账本与本机执行端。云端托管和跨机器协作后置。
- 不默认开启远端仓库 Auto-Merge，不绕过目标仓库权限与审批检查。

---

## 2. 架构全景图与端到端流转

![Super Agent 多端多仓协调架构](assets/architecture.svg)

> 交互式版本（支持节点检索、缩放与动效切换）：[docs/assets/architecture.html](assets/architecture.html)。

```text
1. 采集入队 (Source / Trigger / Thread)
   本机三端（agy app / agy cli / codex cli）或外部源（SourcePoller / POST /events）投递 Trigger
   -> 命中订阅时按工单状态和权限走 Fast Path，外部评论不能恢复已暂停的写单；撤回事件结束旧 Eval 并重评剩余有效 Trigger
   -> 未订阅事件走 Slow Path 进入 Coordinator 评估（空闲允许 precheck 时由 runWatchdogTick 驱动）或 Router Outbox
2. 研判拆单 (Router / Eval / Decision / Mandate / Ticket)
   交互主会话或后台 Assessor 完成 Gate + Assessment 研判
   -> 产出 accept Decision、不可变 Mandate 与带编号 Ticket（T-01..T-nn，支持父子工单权限单调收敛）
   -> 前台先拿到受理编号和状态，启动在后台进行；follow 扩权走 escalateFollow 建新单保留原单
3. 两阶段分池派单 (Coordinator / Executor / ExecutionAdmission / Worker)
   ExecutionAdmission 校验 (adapter, account, model) 持久冷却与预算，必要时执行单次受控降级
   -> SQLite 事务落账并写 sa_engine_effect
   -> 事务外按 poolKey 调用对口 HostWorkerAdapter 拉起 Worker，CAS 写入 running 与 sa_worker_handle
4. 挂起交互与非阻塞巡检 (Attention / Watchdog / WorkerAsyncEvent)
   Worker 需人类答复或审批时通过 /mcp/worker 创建 sa_attention 并走即时通道回投
   Adapter 通过 WorkerAsyncEvent 上报 429 冷却、异步错误或退出；Watchdog 结合 kern.waketime 与并发 probeQuiescenceOnce 巡检
5. 有序静默门禁与回投交付 (Quiescence / 验收门禁 / DeliveryLedger / Channel)
   ready Report 依次过 [1] 版本代次核验 -> [2] confirmQuiescence 静默确权 -> [3] 交付验收门禁（含子工单 Join）
   -> DeliveryLedger 校验 6 级 DeliveryProof 并逐条 SAVEPOINT 审计投递，回执按 Channel 投递
```

---

## 3. 核心领域概念与模块契约

系统复用 `vendor/deepseek/core/` 的五个零外部依赖内核部件（`Intake`、`Evals`、`Tickets`、`Assignments`、`Replies`）及端口契约（`Ports`），核心对象基数与状态演化如下：

| 对象 / 部件 | 核心职责 | 基数与演进边界 |
|---|---|---|
| `Intake` / `Trigger` / `Thread` | 不可变外部事件按 `Thread` 序列串行归档 | `Thread 1:N Trigger`；同一 `Thread` 同时仅允许一个活跃 `Eval` |
| `Evals` / `Decision` / `Mandate` | `Gate`（来源鉴权）+ `Assessment`（语义研判）产出裁决 | `Eval -> Decision`；`accept` 为每张 `Ticket` 生成不可变 `Mandate` |
| `Tickets` / `Ticket` / `Assignment` | `Ticket` 承载需求版本、`dependencies`、父子关系与运行策略；`Assignment` 为单轮执行实例 | `Ticket 1:N Assignment`；每次重启、恢复或权限重构递增单调 `generation`（`1..k`） |
| `Replies` / `Report` / `Attention` / `Outbox` | 结构化进展/完工结论、阻塞审批项及对外回投账本 | `Assignment -> Report / Attention`；`Outbox` 经 `DeliveryLedger` 按精确 `ChannelRef` 原路发送 |

### 3.1 `Source` 与 `Channel`（内置多端入口 + 双托管交付）
- **`source:local` 内置入口**：`source:local` 驻留在 `Coordinator` 进程内部，将 HTTP MCP 与本地 CLI 请求标准化为 `Trigger`（将 `'local'` / `'local-event'` 映射为 `"local:<surface>"` 与 `"local-event:<workspace>"`）。支持 `issue`、`ci`、`chat`、`email`、`calendar` 五类本机来源及撤回/乱序识别。
- **`Outbox` 回投、2 秒合并与 `DeliveryLedger` 分级证据**：`sa_outbox` 实现 `ReplyStatus = 'pending' | 'sent' | 'dropped'` 三态，由 [OutboxRelay](../src/outbox-relay.ts)、[DeliveryLedger](../src/delivery-ledger.ts) 与 [DeliveryAudit](../src/delivery-audit.ts) 协同：
  - **即时阻断通道**：`Attention` 提问/审批请求及 `failed` / `needs_reconcile` 告警绕过合并延迟立即投递。
  - **合并与分级确认**：常规进展按 `ChannelRef` 合并 2 秒，发出前排除已撤回条目。`DeliveryLedger` 强制校验 6 级 `DeliveryProof`（`stdout_sink`、`hook_injected`、`sse_ack`、`native_turn_verified`、`foreground_rendered`、`user_read`），禁止越级伪造与跨工作区确认，每条确认使用独立 `SAVEPOINT` 隔离审计记录并保证幂等。普通客户端 5 秒、`inbox` 120 秒未确认则释放批次保持 `pending`。
- **`Channel`、单真源租约与 `git worktree` 生命周期**：
  - Git 分支与 PR 交付封装 `gh`（GitHub）与 `tea` CLI（Gitea 未登录时读取 `~/.config/tea/config.yml` 或 `GITEA_TOKEN` 回退 REST 接口）。
  - **权威 `AccessMode` 租约与只读镜像**：SQLite `sa_lease` 表是全机目录 `AccessMode` 租约的唯一权威真源。工作区按 `(repoCommonDir, worktreePath)` 识别，`repoCommonDir` 通过 `git rev-parse --git-common-dir` 解析。提交后异步向 `<repoCommonDir>/sa-lease.json`（非 Git 目录向 `$SUPER_AGENT_HOME/leases/<sha256>.json`）写入只读诊断镜像。
  - **独立工作树**：显式请求隔离或同仓写入需要并发时，`Coordinator` 在后台准备 `git worktree`，将实际路径写入执行上下文和租约。交付回执包含工作树与分支。释放租约后仍保留现场，不能据工单终态推断工作树已回收。

### 3.2 `Router`（只读主会话与后台 `Assessor` 双通路）
- **路由与 `/direct`**：三端缺省策略为 `passthrough`，已有显式策略继续生效。启用 `auto-route` 后，Hook 识别后台 Worker，限制主会话直接写入及轮询。`/direct <任务>` 可申请单轮直通，租约有效期 5 分钟，在 `Stop` 或下一轮非 `/direct` 输入时撤销。
- **目录与会话**：前台传递当前工作目录。新窗口可看到同目录、同入口的在途工单和未投结果引用。查询这些引用不消费原窗口的 Outbox，也不代表执行权已迁移。
- **异步受理与扩权不可变**：`sa_submit` 返回工单编号和状态。`PostToolUse` 提示主会话向用户报告受理并结束本轮。AGY 提示执行一次 `super-agent await-outbox` 监听整批工单，Codex 可在下一次心跳取回结果。仅在明确要求同步等待时使用 `sa_wait`。`sa_follow` 遇到扩权请求时保持原 `Mandate` 不变，通过 `escalateFollow` 创建新工单并保留原单与证据。
- **父子工单与 `Thread` 生命周期**：`sa_spawn_subtask`（`src/subtasks.ts`）派生子工单时强制权限、交付与工作区单调收敛，父工单暂停或取消级联作用于非终态子工单。子工单全部完成后，`runDispatchTick` 自动将父工单重入验收；子工单失败且父工单无显式跟踪 `Thread` 时阻止父单自动成功。`POST /threads/lifecycle` 显式管理 `trackLifecycle` 线程结单，`contextOnly: true` 订阅不阻塞结单。
- **两分账与有效非缓存 Token**：会话级分账扣除历史基线，分别统计 `Router` 自耗与 `Worker` 池消耗，并通过 `computeEffectiveTokens` 单独核算净增有效非缓存 Token。
- **无人值守预查**：`Coordinator` 按 Thread 聚合同一范围的候选事件。来源明确允许预查、目录有效且没有活跃前台时，`runWatchdogTick` 自动触发只读评估，可忽略噪声、生成只读复核单或转人工，不能据此授权写入或外发。
- **紧凑 `Inline & Spill` 与 8 跳链式召回**：`Domain.read(ref, { offset, limit })`（`sa_read`）支持按 `Event → Thread → Ticket → Assignment → Report → Evidence → Delivery`（`delivery:<id>`）链式分页展开。控制面工具与 Worker 回调工具均使用 `TicketSummaryView` / `compactTicketForRouter` 省略长 `instructions` 原文。

### 3.3 `Coordinator`（单守护进程、`SAVEPOINT` 收敛与 HTTP MCP 安全契约）
- **单真源账本与 O(1) 批量投影**：`Store` 在单一 `node:sqlite`（WAL + `FULL` 同步）库内维护 `sa_aggregate`、`sa_trigger_thread`、`sa_engine_effect`、`sa_engine_event`、`sa_outbox`、`sa_router_session` 与 4 张规范化索引表：
  - `sa_ticket_index`：承载 `surface`、`pool_key`、`status`、`access_mode`、`requirements_version`、`isolation_mode` 与依赖关系索引；
  - `sa_worker_handle`：持久化 `(ticket_id, assignment_id, generation)`、外部句柄、`pid`/`pgid`、`launch_attempt_id` 及 `sa_worker_handle_host_session` 索引；
  - `sa_attention`：原生提问与安全审批表（`pending | resolved | expired | withdrawn`）；
  - `sa_lease`：`repo_common_dir`、`worktree_path`、`ticket_id`、`assignment_id`、`mode` 唯一目录租约表。
  - `Domain.projectRows` 批量预加载 Handle、待处理 `Attention` 与 `Lease`，使列表与面板状态组装保持 `O(1)` SQLite 查询；`queryTicketRows` 默认按 `archiveRetentionDays`（默认 `14` 天）折叠超期终态工单（活跃工单恒可见，可通过 `--include-archived` 与 `sa_read` 直读）；`EventStreamServer` 在无订阅者时通过 `advanceSeq()` 跳过快照组装。
- **`Store.atomic()` 与两阶段防裂脑派单**：
  - `Store.atomic()` 外层采用 `BEGIN IMMEDIATE`、嵌套层使用 `SAVEPOINT`，异常分支检查 SQLite `db.isInTransaction` 后再回滚，杜绝嵌套状态错位。
  - 派单严格遵循两阶段异步调度，不在事务内执行进程拉起或网络 I/O：1) 事务内将 `Assignment` 置 `launching` 并写入 `launch_attempt_id`；2) 事务外调用 `HostWorkerAdapter.startAssignment` 并落盘 `sa_worker_handle`；3) 以 `(assignmentId, generation, launchAttemptId)` 原子 CAS 切入 `running` 并删除 `sa_engine_effect('launch')`。守护进程重启恢复时优先读取 `sa_worker_handle` 查活与静默核对。
- **本机目录布局、`SUN_LEN` 短路径 Socket 与统一 CLI**：
  - `$SUPER_AGENT_HOME` 默认 `~/.local/state/super-agent/`（`0700`）；配置文件位于 `~/.config/super-agent/settings.json`（`0600`）。
  - `events.sock` 与 `codex.sock` 统一置于 `${TMPDIR:-/tmp}/sa-<uid>-<homeHash8>/`（`0700`，路径严格低于 80 字节，规避 macOS 104 字节 `SUN_LEN` 限制）。
  - 主命令固定为 `super-agent`，完整子命令覆盖：`daemon`、`install-launchd`、`install-hooks`、`on|off|policy`、`watchdog`（含 `--once`、`--observe`、`--explain`、`--policy-apply`、`--policy-history`、`--rollback`）、`status`（含 `--all`、`--include-archived`、`DaemonBuildInfo` 与 `versionSkew`）、`submit`、`follow`、`read`、`pause|cancel|resume`、`approve`（含 `--once-approval`）、`takeover`、`inbox`、`spawn-subtask`、`preauth`、`trial`、`event`、`poll-sources`、`subscribe|unsubscribe`、`await-outbox`、`watch`、`rex`、`a2a`、`exchange` 与 `worker-progress|worker-attention|worker-report`。
- **环回 Streamable HTTP MCP 拓扑、桥接与鉴权规则**：
  - **单进程服务与多路复用桥接**：由 `launchd` 保活单个 `Coordinator` 进程，在 `http://127.0.0.1:<port>` 提供 Streamable HTTP MCP；URL 直连宿主直接接入，stdio 宿主通过多路复用 `bin/router-mcp-bridge.mjs`（按 `mtimeMs` 缓存 `daemon.json` 与 `auth.token`，401 或网络错误时主动失效重试）转发并支持 `notifications/cancelled` 并发取消。
  - **双端点分权、16 个 MCP 工具与 12 个 HTTP 路由**：
    - `/mcp`（13 个 Router 工具）：`sa_submit`、`sa_follow`、`sa_wait`、`sa_control`、`sa_resolve_attention`、`sa_status`、`sa_read`、`sa_policy`、`sa_subscribe`、`sa_spawn_subtask`、`sa_diagnose`、`sa_memory`、`sa_open_panel` 及面板资源 `ui://super-agent/panel.html`，强制校验 `Authorization: Bearer <auth.token>`、`Host === 127.0.0.1:<port>` 与本地 `Origin` 白名单。
    - `/mcp/worker`（3 个 Worker 工具）：仅暴露 `sa_worker_progress`、`sa_worker_attention`、`sa_worker_report`，硬绑定 `(ticketId, assignmentId, generation)` 短期令牌（通过 `0600` 凭证文件传递），`generation` 终止即吊销。
    - 控制面与运维 HTTP 路由：`/healthz`、`/policy`、`/events`、`/sources/poll`、`/threads/lifecycle`、`/router/heartbeat`、`/router/foreground`、`/router/delivery-audit`、`/watchdog/once`、`/watchdog/explain`。
  - **会话绑定与同 UID 边界**：`ChannelRef` 绑定 `{ source: "local:<surface>", thread: "<clientSessionId>", address: { surface, clientSessionId, workspace } }`，守护重启返回 HTTP `404` 触发重握防串台。`CodexAppServerAdapter` 通过 Seatbelt 阻断读取 `auth.token`；共享同 UID 的 `AgyAppAdapter` 与未沙箱化本地构建脚本处于同一用户安全域内。
  - **AGY 桌面与 CLI 数据目录隔离**：桌面 `agy app` 使用 `~/.gemini/antigravity`；`agy cli` `Worker` 固定传入 `--gemini-dir .gemini --app-data-dir antigravity-cli` 并保底非空 `HOME`，稳定解析至 `~/.gemini/antigravity-cli`。

### 3.4 `Executor`、`ExecutionAdmission` 与三端对口 `Worker` 池
`Coordinator` 按 `poolKey`（`agy-app` / `agy-cli` / `codex-cli`）独立核算配额（开源默认每池 `8`，本机可配 `10 / 10 / 10`），单池满载不阻塞另两端，统一施加 `guardrails.maxExclusiveExec`（默认 `4`）与 `ExecutionAdmission`（[execution-admission.ts](../src/execution-admission.ts)）持久化准入控制：
- **持久化准入与受控降级**：按 `(adapter, account, model)` 键持久化长配额冷却（解析 `Resets in ...` / `Retry-After`），跨重启保留冷却不盲目重拉；在有效额度证据下每单最多降级 1 次备用模型并记录遥测；Watchdog 仅豁免受冷却键影响的工单，不冻结同池其他健康工单。

```ts
export type AccessMode = "live_read" | "exclusive_exec" | "write";
export type AgentRole = "router" | "worker" | "reviewer" | "watchdog";
export type PoolKey = "agy-app" | "agy-cli" | "codex-cli";

export interface ExecutorCapabilities {
  readonly canSteerInFlight: boolean;
  readonly canDeliverWhenIdle: boolean;
  readonly canStopHard: boolean;
  readonly canResume: boolean;
  readonly canCollectMissedResult: boolean;
  readonly supportsAttentionBridge: boolean;
  readonly isolation: "seatbelt" | "process_group" | "app_policy" | "none";
}

export interface HostWorkerAdapter {
  readonly adapter: AdapterKind;
  readonly capabilities?: ExecutorCapabilities;
  startAssignment(ctx: LaunchContext, roleModel: RoleModel): Promise<WorkerHandle>;
  deliverInput(handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck>;
  requestStop(handle: WorkerHandle, reason: string): Promise<void>;
  probeQuiescenceOnce?(handle: WorkerHandle): Promise<QuiescenceState>;
  confirmQuiescence(handle: WorkerHandle): Promise<QuiescenceState>;
  collectMissedResult?(handle: WorkerHandle, context: {
    readonly ticketId: string; readonly accessMode: AccessMode;
    readonly gitDeliveryMode: GitDeliveryMode; readonly workspaceDir: string;
  }): Promise<MissedResultCandidate | null> | MissedResultCandidate | null;
  resumeSession?(handle: WorkerHandle): Promise<{ readonly resumed: boolean; readonly reason?: string }>;
  setAsyncEventCallback?(cb: (event: WorkerAsyncEvent) => void): void;
}
```

- **`AgyAppAdapter`（对口 `agy app`）**：通过 `$ANTIGRAVITY_LS_ADDRESS` 调用 `product.v1.ConversationService` 创建带 `super-agent` 标签的后台对话并自动归档；声明 `canStopHard: false`，写单追加被拒时不自动换代而转入 `needs_reconcile`。`Worker` 通过 `super-agent worker-progress / worker-attention / worker-report --token-file ...` 回调，结合 `agy-transcript` O(1) 增量游标采集用量及结构化 JSONL 静默过滤。
- **`AgyCliAdapter`（对口 `agy cli`）**：以独立进程组（`detached: true`）拉起 `agy acp`，支持 90 秒 Warm Keep-Alive 复用同进程热投递后续轮次。支持跨 chunk 流式 `429` 识别并立即通过 `WorkerAsyncEvent` 触发止损、`set_model` 拒绝报错、非 `429` 异步错误直达 `Coordinator`、`session/request_permission` 经 `Attention` 桥接且对 `auth.token` 等敏感路径 fail-closed 拒绝，以及只读 `collectMissedResult` 补收与 `agy --conversation <id>` 终端接管。
- **无目录会话（`sa:no-workspace`）边界**：仅对 `agy-app` 与 `agy-cli` 开放，恒锁定 `live_read` 与 `local_only`，免写 `sa_lease` 真并发执行，双向禁止与物理目录工单跨作用域依赖。
- **`CodexAppServerAdapter`（对口 `codex cli`）**：托管私有 `codex app-server`（短路径 `codex.sock`），禁用外部可写 MCP 并通过 `mcpServerStatus/list` 断言；装配 per-assignment Seatbelt 沙箱（阻断读取 `auth.token` 与写入 `direct-turns` 等守护状态目录）并注入 `SA_ASSIGNMENT_ID`；采用异步 `/bin/ps` 扫描（100ms 共享快照）与 `codex-transcript` 15s TTL 负缓存，支持只读 `collectMissedResult` 补收与 `codex resume <threadId>` 接管。
- **`InMemoryExecutorAdapter`**：用于内存 SQLite 回归测试验证两阶段派单、分池隔离与崩溃恢复不变量。

### 3.5 `Watchdog`（休眠鲁棒、非阻塞并发巡检与独立诊断）
- **运行形态与零开销豁免**：随 `Coordinator` 定时调度运行，并辅以 `launchd` 探活入口 `super-agent watchdog --once`；等待 `Attention` 与受 `ExecutionAdmission` 冷却键影响的工单豁免超时，零模型消耗。
- **异步唤醒感知与非阻塞并发巡检**：通过异步 `readMacOsWakeTimeMsAsync`（`sysctl kern.waketime`）与持久化单调偏移识别休眠唤醒，叠加默认 `120s` 宽限期；探测阶段优先调用 `adapter.probeQuiescenceOnce` 并以有界并发（上限 `6`）执行，探测完成后按序串行提交 CAS 对账。
- **独立诊断与策略回滚**：`diagnoseStalls` 默认关闭；开启时仅派只读诊断（全机并发 1，单工单冷却 15 分钟，同一指纹最多 2 次）。独立 CLI `watchdog --observe|--explain|--policy-apply|--policy-history|--rollback`（[independent-watchdog.ts](../src/independent-watchdog.ts)）与 `GET /watchdog/explain` 只读查询 `/healthz` 与 SQLite，支持报告响应超时、等待、限流、慢进展、重复进展及基础设施异常，支持策略版本化审计与回滚。

---

## 4. 角色模型配置体系（`RoleModel`）

配置文件 `~/.config/super-agent/settings.json` 支持按接入端与角色配置模型、备用模型、推理档位、归档时间、轮询来源和验收命令。模型默认继承宿主。`verification` 以绝对目录为键，每条命令是可执行文件和参数构成的数组，执行目录跟随实际工作树。

```ts
export interface RoleModel {
  readonly provider?: string;
  readonly model: string | null;
  readonly reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max";
  readonly fallbacks?: readonly RoleModel[];
}

export interface SurfacePoolConfig {
  readonly maxWorkers: number;              // 开源默认 8，多核本机可配 10
  readonly adapter: "agy-app" | "agy-cli" | "codex-app-server";
  readonly roles: {
    readonly router: RoleModel;             // 推荐低推理档位
    readonly worker: RoleModel;             // 高阶执行模型
    readonly reviewer?: RoleModel;          // 可选跨池只读复核模型
    readonly watchdog: RoleModel;           // 异常只读诊断模型
  };
}

export interface HostRoutingSettings {
  readonly schemaVersion: number;
  readonly listenPort?: number;
  readonly defaultSurface: PoolKey;
  readonly routing: "same-surface";
  readonly guardrails: { readonly maxExclusiveExec: number };
  readonly archiveRetentionDays?: number;   // 默认 14（0 表示不折叠）
  readonly gitea?: { readonly baseUrl?: string };
  readonly diagnoseStalls?: boolean;
  readonly verification?: Readonly<Record<string, readonly (readonly string[])[]>>;
  readonly sources?: SourcePollerConfig;
  readonly pools: Record<PoolKey, SurfacePoolConfig>;
}
```

- **四角色路由与预算守卫**：`ModelRouter`（[model-router.ts](../src/model-router.ts)）按角色、任务复杂度与已耗 Token 预算选择模型配置；预算超限直接阻断 `beginLaunch`；`rate_limit` 时仅在同池独立额度与有效证据下触发单次受控降级。
- **三端对口路由与显式跨池 `Reviewer`**：交互指令默认按 `routing: "same-surface"` 路由；仅当建单显式传入 `role: "reviewer"`（`accessMode: "live_read"`）与 `targetPool` 时才进入指定复核池。
- **非撤销授权与策略重验**：升级 `Policy` 或修改配置不撤销有效执行期 `Mandate`；`queued` 或 `resume` 重入队列的工单在重调度时通过 `policy.revalidate` 校验新规则。单次任务交付策略 `gitDeliveryMode`（`local_only | push_pr | auto_merge_authorized`）存储于 `sa_ticket_index`。

---

## 5. 并发不变量、前台边界与有序完工门禁

### 5.1 前台、来源、记忆与跨实例边界
- **前台与执行位置**：`/router/foreground`（[foreground-workbench.ts](../src/foreground-workbench.ts)）校验账号、执行位置、宿主机/容器目录映射与工单前台版本；接管在一个事务中更新当前会话、版本、转交历史和待投消息，撤销旧批次确认。`startTurn` 系统回执标记 `human: false` 与 `authorizesNewWork: false`。
- **主动回报**：`inbox` 在忙时延后普通结果，Attention 等紧急消息可优先处理。受控 Codex 模式在起轮前核对实际目录、线程和空闲状态，看到对应完成轮和公开回答后才经 `DeliveryLedger` 确认。
- **本机来源**：`sources.enabled` 与 `sources.local` 指定允许的范围，`super-agent event --input <文件或->` 每次导入一条 JSON（`issue`/`ci`/`chat`/`email`/`calendar`），`local-source.ts` 经 `PrivacyGuard` 对报告草稿自动脱敏并处理撤回重放。
- **长期决策记忆**：`sa_memory`（[decision-memory.ts](../src/decision-memory.ts)）在绑定入口、会话与实际目录内使用，支持 `record`、`correct`、`revoke`、`propose`、`confirm`、`forget`、`recall`、`history`，写入前经 `assertNoSecrets()` 强拦截，召回内容不能替代新的用户授权。
- **本机双实例协作**：同系统用户下分别指定 `--home` 时，支持 `a2a`（[a2a-delegation.ts](../src/a2a-delegation.ts)，双向授权、权限封顶、进度/Attention/验收/取消/撤权与独立审计）与 `exchange`（[local-exchange.ts](../src/local-exchange.ts)，报告引用双向确认交换与撤权），均无需共享底层会话和凭据。

### 5.2 有序完工门禁

```text
Worker 提交 ready Report
  ├─ [1] 核对 Assignment、代次、线程、轮次、版本、未投输入与未决 Attention
  │      ├─ 不匹配时留存过期证据，保留占用
  │      └─ 匹配时保存候选报告并转入 verifying
  ├─ [2] Executor.confirmQuiescence 核实原执行状态
  │      ├─ 已知原生执行轮仍在进行时保留候选，待巡检续验
  │      └─ 缺适配器、证据冲突或无法确认退出时进入 needs_reconcile
  └─ [3] 按执行代次验收，前后复核依赖快照与子工单完成态
         ├─ 项目验收失败时记录 rejected，按剩余额度重排或转 failed
         ├─ 远端交付前核对授权与实际验收提交，结果不明时保留请求供核对
         └─ 通过后原子置 completed，释放租约与运行槽，推进下游及父工单验收
```

- **执行与租约**：等待人工答复时，只要原执行仍活跃，就保留运行槽和租约。Codex 原生审批通过 `attentionBridge` 答复原请求，断线时撤回。AGY App 无法追加时等原执行静默（`canStopHard: false` 转 `needs_reconcile`），AGY CLI 在原进程已确认退出后可将答复带入下一代。
- **停止与核对**：`pause` 和 `cancel` 先登记意图，再独立向原执行端请求停止。启动中取消也要等到取得句柄并确认退出。仍可能写入时保留租约，`needs_reconcile` 不能通过普通暂停、恢复或降级绕过。

---

## 6. 架构溯源与上游致谢

本项目的领域模型、核心状态机与多角色理念衍生自 [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT License，提交 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`）及设计文章《Super-agent 设计探索》（逐章对照见 [源头设计对照笔记](references/super-agent-design-exploration.md)）。

| 维度 | 上游 `dsh-superagent-prototype` | 本项目架构设计 |
|---|---|---|
| **核心词汇与状态机 (`src/core`)** | `Source`、`Trigger`、`Thread`、`Eval`、`Mandate`、`Ticket`、`Assignment`、`Executor`、`Outbox` | 100% 沿用原生概念与 `vendor/deepseek/core` 纯状态机边界 |
| **持久化账本与事务** | 单仓 `node:sqlite` JSON 聚合与 `Outbox` | WAL + `SAVEPOINT` 收敛单真源、`O(1)` 批量投影、两阶段派单、`DeliveryLedger` 逐条审计隔离与先静默后门禁 |
| **控制入口与观察界面** | `@deepseek-ai/dsh` + `Cordis` + Web Panel + `tmux` | 去 DSH 化：本地三端（`agy cli`/`app`、`codex cli`）+ `launchd` + `super-agent rex` 观察 |
| **Worker 端口与 `RoleModel`** | 面向 `dsh-superagent-router` / `worker` 预设 | 按三端对口分池：`AgyAppAdapter`、`AgyCliAdapter` 与 `CodexAppServerAdapter` 各自配置 `RoleModel` 与 `ExecutionAdmission` 冷却 |
| **仓库支持与交付通道** | 绑定单一 `github.com` 仓库与 `gh` CLI | `SQLite sa_lease` 单一真源 + `<git-common-dir>/sa-lease.json` 只读镜像 + 可选 `worktree`，覆盖本地、`gh` 与 `tea` |
