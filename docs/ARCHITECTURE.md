# Super Agent 架构设计说明书

Super Agent 是面向 macOS 本机多终端工作流的异步多代理协调器。系统基于 DeepSeek 开源领域内核 `vendor/deepseek/core/`（MIT）构建，统一协调三个本地入口——**Antigravity 桌面应用（`agy app`）**、**Antigravity 终端（`agy cli`）**与 **Codex 终端（`codex cli`）**——在只读 `Router` 主控入口与单个常驻 `Coordinator` 守护进程下完成多仓并发拆单、工作区锁隔离、非阻塞巡检与 PR 交付。

领域核心词汇以 [GLOSSARY.md](../GLOSSARY.md) 为唯一真源，关键架构权衡见 [docs/adr/](adr/)。

---

## 1. 设计目标与刻意不做项

### 1.1 目标
1. **双通路 `Source` 与只读 `Router`**：统一接入 `agy app`（含 MCP App 侧栏面板）、`agy cli` 与 `codex cli`。`Auto-Route Gate` 开启（`auto-route`）时，前台主会话挂载为只读 `Router` 经 `/mcp` 拆单并立即返回，切回 `passthrough` 即退回原生直通；无人值守事件触发时由 `Coordinator` 经 `Engine.Assessor` 按 `roles.router` 拉起一次性只读评估会话。
2. **三端一一对口 `Worker` 与独立并发池**：在同一 `Executor` 端口下提供 `AgyAppAdapter`（`agy app`）、`AgyCliAdapter`（`agy cli`）与 `CodexAppServerAdapter`（`codex cli`）三个实现。各端维护独立并发池（开源默认每池 `8`，多核本机可配 `10 / 10 / 10`），互不饿死，并支持按 `router` / `worker` / `reviewer` / `watchdog` 角色配置 `RoleModel`。
3. **跨托管多仓库隔离与 PR 交付**：同一工作区语义覆盖纯本地目录、GitHub（`gh`）与自建 Gitea（`tea` CLI，未登录时读取 `~/.config/tea/config.yml` 或 `GITEA_TOKEN` 回退 REST 接口）。SQLite `sa_lease` 维护权威 `live_read` / `exclusive_exec` / `write` 三态 `AccessMode` 租约，向 `<git-common-dir>/sa-lease.json` 输出只读诊断镜像，并支持可选 `git worktree` 隔离并发。
4. **独立进程保活与无劫持观察**：`Coordinator` 由 macOS 用户级 `launchd` 常驻保活（内置确定性巡检并辅以 `launchd` 轻量只读 `Watchdog` 探活）。`super-agent rex` 驱动外部多终端复用器 `rex` 作为只读观察窗展示工单态势与 `Worker` 输出流，替代易与输入法冲突的薄 PTY 包装器与 `tmux`。

### 1.2 刻意不做项
- 不依赖 `@deepseek-ai/dsh`、`Cordis` 或 `tmux`。
- 不引入集中式云端状态库或跨账号共享远端锁。
- 不默认开启远端仓库 Auto-Merge，不绕过目标仓库权限与审批检查。

---

## 2. 架构全景图与端到端流转

![Super Agent 多端多仓协调架构](assets/architecture.svg)

> 交互式版本（支持节点检索、缩放与动效切换）：[docs/assets/architecture.html](assets/architecture.html)。

```text
1. 采集入队 (Source / Trigger / Thread)
   本机三端（agy app / agy cli / codex cli）或外部源（SourcePoller / POST /events）投递 Trigger
   -> 命中已订阅 Thread 时走 Fast Path 直通在跑或唤醒对应 Worker（0 Router Token）
   -> 未订阅事件走 Slow Path 进入 Coordinator 评估或 Router Outbox
2. 研判拆单 (Router / Eval / Decision / Mandate / Ticket)
   交互主会话或后台 Assessor 完成 Gate + Assessment 研判
   -> 产出 accept Decision、不可变 Mandate 与带编号 Ticket（T-01..T-nn）
   -> Router 默认全双工异步立即返回，不阻塞主会话（/direct 支持单回合免检直通）
3. 两阶段分池派单 (Coordinator / Executor / Assignment / Worker)
   SQLite 事务落账并写 sa_engine_effect
   -> 事务外按 poolKey 调用对口 HostWorkerAdapter 拉起 Worker
   -> CAS 写入 running 与 sa_worker_handle
4. 挂起交互与非阻塞巡检 (Attention / Watchdog)
   Worker 需人类答复或审批时通过 /mcp/worker 创建 sa_attention 并走即时通道回投
   Watchdog 结合异步 kern.waketime 防误判，以有界并发 probeQuiescenceOnce 巡检并按代次对账
5. 有序静默门禁与回投交付 (Quiescence / 验收门禁 / OutboxRelay / Channel)
   ready Report 依次过 [1] 版本代次核验 -> [2] confirmQuiescence 静默确权 -> [3] 交付验收门禁
   -> 原子释放锁与槽位，OutboxRelay 经 /router/heartbeat 或 SSE 去重回投，Channel 提交 PR
```

---

## 3. 核心领域概念与模块契约

系统复用 `vendor/deepseek/core/` 的五个零外部依赖内核部件（`Intake`、`Evals`、`Tickets`、`Assignments`、`Replies`）及端口契约（`Ports`），核心对象基数与状态演化如下：

| 对象 / 部件 | 核心职责 | 基数与演进边界 |
|---|---|---|
| `Intake` / `Trigger` / `Thread` | 不可变外部事件按 `Thread` 序列串行归档 | `Thread 1:N Trigger`；同一 `Thread` 同时仅允许一个活跃 `Eval` |
| `Evals` / `Decision` / `Mandate` | `Gate`（来源鉴权）+ `Assessment`（语义研判）产出裁决 | `Eval -> Decision`；`accept` 为每张 `Ticket` 生成不可变 `Mandate` |
| `Tickets` / `Ticket` / `Assignment` | `Ticket` 承载需求版本、`dependencies` 与运行策略；`Assignment` 为单轮执行实例 | `Ticket 1:N Assignment`；每次重启、恢复或权限重构递增单调 `generation`（`1..k`） |
| `Replies` / `Report` / `Attention` / `Outbox` | 结构化进展/完工结论、阻塞审批项及对外回投账本 | `Assignment -> Report / Attention`；`Outbox` 按精确 `ChannelRef` 原路发送 |

### 3.1 `Source` 与 `Channel`（内置多端入口 + 双托管交付）
- **`source:local` 内置入口**：`source:local` 驻留在 `Coordinator` 进程内部，将 HTTP MCP 与本地 CLI 请求标准化为 `Trigger`（将 `'local'` / `'local-event'` 映射为 `"local:<surface>"` 与 `"local-event:<workspace>"`）。
- **`Outbox` 回投、2 秒合并与撤回安全**：`sa_outbox` 实现 `ReplyStatus = 'pending' | 'sent' | 'dropped'` 三态：
  - **即时阻断通道**：`Attention` 提问/审批请求及 `failed` / `needs_reconcile` 告警绕过合并延迟立即投递。
  - **2 秒引用合并窗口**：常规进展汇报按 `ChannelRef` 在内存中做 2 秒防抖合并，缓冲区仅存消息 ID 列表。刷出时进入 `Store.atomic()` 回查 `sa_outbox`，仅拼接仍为 `'pending'` 的条目并原子标记为 `'sent'`（已被 `outbox.withdraw(id)` 标为 `'dropped'` 的旧条目自动跳过）。客户端离线时消息保留 `'pending'` 态，待下次发话 `/router/heartbeat` 顺路 flush 或重连 SSE 后送达。
- **`Channel`、单真源租约与 `git worktree` 生命周期**：
  - Git 分支与 PR 交付封装 `gh`（GitHub）与 `tea` CLI（Gitea 未登录时读取 `~/.config/tea/config.yml` 或 `GITEA_TOKEN` 回退 REST 接口）。
  - **权威 `AccessMode` 租约与只读镜像**：SQLite `sa_lease` 表是全机目录 `AccessMode` 租约的唯一权威真源。工作区按 `(repoCommonDir, worktreePath)` 识别，`repoCommonDir` 通过 `git rev-parse --git-common-dir` 解析。提交后异步向 `<repoCommonDir>/sa-lease.json`（非 Git 目录向 `$SUPER_AGENT_HOME/leases/<sha256>.json`）写入只读诊断镜像。
  - **`git worktree` 分配与回收**：当建单显式传入 `isolateWorktree: true`，或同一 `repoCommonDir` 同时存在 2 张及以上运行态 `write` 工单时，`Channel` 自动在 `$SUPER_AGENT_HOME/worktrees/<repoHash8>/<ticketId>-g<generation>` 检出语义分支。工单交付或 `cancel` 且工作树干净后自动回收；若携带未提交现场进入 `needs_reconcile`，保留现场供人工核对。

### 3.2 `Router`（只读主会话与后台 `Assessor` 双通路）
- **门控与 `/direct` 单回合免检**：`agy app`、`agy cli` 与 `codex cli` 默认开启 `Auto-Route Gate`（`auto-route`，支持 `/sa off` 或 `super-agent off` 切回 `passthrough`，守护离线自动 Fail-Open）。开启后，双宿主 Hook 识别并豁免后台 `Worker`，阻断主会话写操作与 `schedule` 轮询；需要临时直接改写时，在提示首行使用 `/direct <任务>` 签发 `$SUPER_AGENT_HOME/direct-turns/<sha256>.json`（`0600`、5 分钟 TTL）免检租约，在 `Stop` 或下轮非 `/direct` 用户发话时自动撤销。
- **目录继承与 `Session Rollover`**：`sa_submit` 按 `x-super-agent-workspace` → `sa_router_session.workspaceDir` → `session.defaultWorkspace` 自动继承当前执行目录；新开同目录主窗口时，`/router/heartbeat` 自动注入同目录历史窗口的在途工单。
- **派单停轮、响应式唤醒与异步回投**：`PostToolUse` 在 `sa_submit` 成功后强制主会话立即停轮交还控制权（AGY 端触发一次后台 `super-agent await-outbox` 只读订阅 `events.sock` 响应式唤醒，Codex 端直接结束本轮），并由 `OutboxRelay` 在 macOS 触发桌面提示；仅在显式要求同步等待时调用 `sa_wait`（默认 `45s`、上限 `120s`）。
- **两分账与有效非缓存 Token**：会话级分账扣除历史基线，分别统计 `Router` 自耗与 `Worker` 池消耗，并通过 `computeEffectiveTokens` 单独核算净增有效非缓存 Token。
- **非交互旁路（`Engine.Assessor`）**：后台 `event` 触发且无活跃前台主会话承接时，`Coordinator` 通过 `Engine` 的 `Assessor.request` 接口，使用 `settings.defaultSurface` 对应池的 `roles.router` 模型拉起一次性只读评估会话并调用 `decide`。
- **紧凑 `Inline & Spill` 与按需召回**：`Domain.read(ref, { offset, limit })`（`sa_read`）支持按 `Event → Thread → Ticket → Assignment → Report → Evidence` 链式分页展开。控制面工具（`sa_submit`、`sa_follow`、`sa_wait`、`sa_control`、`sa_resolve_attention`、`sa_status`）与 Worker 回调工具（`sa_worker_progress`、`sa_worker_report`）均使用 `TicketSummaryView` / `compactTicketForRouter` 省略长 `instructions` 原文，防止触发宿主大体积落盘导致二次读取。

### 3.3 `Coordinator`（单守护进程、`SAVEPOINT` 收敛与 HTTP MCP 安全契约）
- **单真源账本与 O(1) 批量投影**：`Store` 在单一 `node:sqlite`（WAL + `FULL` 同步）库内维护 `sa_aggregate`、`sa_trigger_thread`、`sa_engine_effect`、`sa_engine_event`、`sa_outbox`、`sa_router_session` 与 4 张规范化索引表：
  - `sa_ticket_index`：承载 `surface`、`pool_key`、`status`、`access_mode`、`requirements_version`、`isolation_mode` 与依赖关系索引；
  - `sa_worker_handle`：持久化 `(ticket_id, assignment_id, generation)`、外部句柄、`pid`/`pgid`、`launch_attempt_id` 及 `sa_worker_handle_host_session` 索引；
  - `sa_attention`：原生提问与安全审批表（`pending | resolved | expired | withdrawn`）；
  - `sa_lease`：`repo_common_dir`、`worktree_path`、`ticket_id`、`assignment_id`、`mode` 唯一目录租约表。
  - `Domain.projectRows` 批量预加载 Handle、待处理 `Attention` 与 `Lease`，使列表与面板状态组装保持 `O(1)` SQLite 查询；`queryTicketRows` 默认按 `archiveRetentionDays`（默认 `14` 天）折叠超期终态工单以保持热点视图紧凑（永不删库，活跃工单恒可见，可通过 `includeArchived` / `--include-archived` 与 `sa_read` 直读）；`listRecentOutbox` 使用受限倒序读取替代全表扫描；`EventStreamServer` 在无订阅者时通过 `advanceSeq()` 跳过快照组装；`refreshTranscriptUsagesThrottled` 对空闲会话采用 30s/60s 退避并定期清理轮询缓存。
- **`Store.atomic()` 与两阶段防裂脑派单**：
  - `Store.atomic()` 外层采用 `BEGIN IMMEDIATE`、嵌套层使用 `SAVEPOINT`，异常分支检查 SQLite `db.isInTransaction` 后再回滚，杜绝嵌套状态错位。
  - 派单严格遵循两阶段异步调度，不在事务内执行进程拉起或网络 I/O：1) 事务内将 `Assignment` 置 `launching` 并写入 `launch_attempt_id`；2) 事务外调用 `HostWorkerAdapter.startAssignment` 并落盘 `sa_worker_handle`；3) 以 `(assignmentId, generation, launchAttemptId)` 原子 CAS 切入 `running` 并删除 `sa_engine_effect('launch')`。守护进程重启恢复时优先读取 `sa_worker_handle` 查活与静默核对。
- **本机目录布局、`SUN_LEN` 短路径 Socket 与统一 CLI**：
  - `$SUPER_AGENT_HOME` 默认 `~/.local/state/super-agent/`（`0700`）；配置文件位于 `~/.config/super-agent/settings.json`（`0600`）。
  - `events.sock` 与 `codex.sock` 统一置于 `${TMPDIR:-/tmp}/sa-<uid>-<homeHash8>/`（`0700`，路径严格低于 80 字节，规避 macOS 104 字节 `SUN_LEN` 限制）。
  - 主命令固定为 `super-agent`，覆盖 `daemon`、`install-launchd`、`install-hooks`、`on|off|policy`、`watchdog --once`、`status [--all] [--include-archived]`、`read <ref>`、`pause|cancel|resume`、`approve`、`event`、`poll-sources [--once]`、`subscribe|unsubscribe`、`await-outbox`、`rex` 与 `worker-progress|worker-attention|worker-report`。
- **环回 Streamable HTTP MCP 拓扑、桥接与鉴权规则**：
  - **单进程服务与多路复用桥接**：由 `launchd` 保活单个 `Coordinator` 进程，在 `http://127.0.0.1:<port>` 提供 Streamable HTTP MCP；URL 直连宿主直接接入，stdio 宿主通过多路复用 `bin/router-mcp-bridge.mjs`（按 `mtimeMs` 缓存 `daemon.json` 与 `auth.token`，401 或网络错误时主动失效重试）转发并支持 `notifications/cancelled` 并发取消。
  - **双端点分权与 HTTP 安全校验**：
    - `/mcp`：暴露只读 `Router` 工具（含 `sa_subscribe` 与 `sa_submit.threads`）与面板资源 `ui://super-agent/panel.html`，强制校验 `Authorization: Bearer <auth.token>`、`Host === 127.0.0.1:<port>` 与本地 `Origin` 白名单。
    - `/events`：接收外部或 Hook（如 `/t <ticketId>`）投递的 `Trigger` 事件；命中已订阅 `Thread` 时走 **Fast Path** 直接推入或唤醒对应 `Worker`（0 `Router` Token），未订阅事件走 **Slow Path** 写入在线 `Router` 的 `Outbox` 待评估。
    - `/sources/poll`：由 `SourcePoller`（[source-poller.ts](../src/source-poller.ts)）按 `settings.json` 中的 `sources` 增量轮询 GitHub（`gh api`）与 Gitea（`fetch` + `tea` / `GITEA_TOKEN`）评论，首次轮询仅写入 SQLite `source_cursor` 基线游标防历史洪峰，去重后统一投递 `Domain.ingestEvent` 触发 Fast/Slow Path。
    - `/router/heartbeat`：供双宿主本地 Hook 同步 `Router` 会话状态与增量 Token 用量，并内联返还当前会话与同目录历史窗口（Session Rollover）的活跃工单、挂起 `Attention` 与由 `OutboxRelay`（[outbox-relay.ts](../src/outbox-relay.ts)）统一去重/同批合并的顺风车 `Outbox`。
    - `/mcp/worker`：仅暴露 `sa_worker_progress`、`sa_worker_attention`、`sa_worker_report`，硬绑定 `(ticketId, assignmentId, generation)` 短期令牌（通过 `0600` 凭证文件传递），`generation` 终止即吊销。
  - **会话绑定与同 UID 边界**：`ChannelRef` 绑定 `{ source: "local:<surface>", thread: "<clientSessionId>", address: { surface, clientSessionId, workspace } }`，守护重启返回 HTTP `404` 触发重握防串台。边界声明：`CodexAppServerAdapter` 通过 Seatbelt 阻断读取 `auth.token`；共享同 UID 的 `AgyAppAdapter` 与未沙箱化本地构建脚本处于同一用户安全域内。
  - **AGY 桌面与 CLI 数据目录隔离**：桌面 `agy app` 使用 `~/.gemini/antigravity`；`agy cli` `Worker` 固定传入 `--gemini-dir .gemini --app-data-dir antigravity-cli` 并保底非空 `HOME`，稳定解析至 `~/.gemini/antigravity-cli`。

### 3.4 `Executor` 与三端对口 `Worker` 池
`Coordinator` 按 `poolKey`（`agy-app` / `agy-cli` / `codex-cli`）独立核算配额（开源默认每池 `8`，本机可配 `10 / 10 / 10`），单池满载不阻塞另两端，统一施加 `guardrails.maxExclusiveExec`（默认 `4`）与同宿主 `429` 协同退避：

```ts
export type AccessMode = "live_read" | "exclusive_exec" | "write";
export type AgentRole = "router" | "worker" | "reviewer" | "watchdog";
export type PoolKey = "agy-app" | "agy-cli" | "codex-cli";

export interface HostWorkerAdapter {
  readonly adapter: AdapterKind;
  startAssignment(ctx: LaunchContext, roleModel: RoleModel): Promise<WorkerHandle>;
  deliverInput(handle: WorkerHandle, batch: readonly WorkerInput[]): Promise<DeliveryAck>;
  requestStop(handle: WorkerHandle, reason: string): Promise<void>;
  probeQuiescenceOnce?(handle: WorkerHandle): Promise<QuiescenceState>;
  confirmQuiescence(handle: WorkerHandle): Promise<QuiescenceState>;
}
```

- **`AgyAppAdapter`（对口 `agy app`）**：通过 `$ANTIGRAVITY_LS_ADDRESS` 调用 `product.v1.ConversationService` 创建带 `super-agent` 标签的后台对话并自动归档；`Worker` 通过 `super-agent worker-progress / worker-attention / worker-report --token-file ...` 回调。提供瞬时 `probeQuiescenceOnce` 与带超时轮询 `confirmQuiescence`，并结合 `agy-transcript` O(1) 增量游标采集用量及结构化 JSONL 后台任务静默防护（过滤源码字面量误报）。
- **`AgyCliAdapter`（对口 `agy cli`）**：以独立进程组（`detached: true`）拉起 `agy acp`，支持 90 秒 Warm Keep-Alive 复用同进程热投递后续轮次，并在 `session/request_permission` 拦截越权写操作；自动绑定 `onTokenUsage` 采集 transcript 用量，提供非阻塞 `probeQuiescenceOnce` 检查 PGID 存活，支持 `agy --conversation <id>` 终端接管。
- **无目录会话（`sa:no-workspace`）边界**：仅对 `agy-app` 与 `agy-cli` 开放，恒锁定 `live_read` 与 `local_only`，免写 `sa_lease` 真并发执行，双向禁止与物理目录工单跨作用域依赖。
- **`CodexAppServerAdapter`（对口 `codex cli`）**：托管私有 `codex app-server`（短路径 `codex.sock`），禁用外部可写 MCP 并通过 `mcpServerStatus/list` 断言；装配 per-assignment Seatbelt 沙箱（阻断读取 `auth.token` 与写入 `direct-turns` 等守护状态目录）并注入 `SA_ASSIGNMENT_ID`；采用异步 `/bin/ps` 扫描（100ms 共享快照，杀进程时主动失效）与 `codex-transcript` 15s TTL 负缓存，支持 `codex resume <threadId>` 接管。
- **`InMemoryExecutorAdapter`**：用于内存 SQLite 回归测试验证两阶段派单、分池隔离与崩溃恢复不变量。

### 3.5 `Watchdog`（休眠鲁棒、非阻塞并发巡检与熔断恢复）
- **运行形态与零开销豁免**：随 `Coordinator` 定时调度运行，并辅以 `launchd` 探活入口 `super-agent watchdog --once`；等待 `Attention` 与同宿主 `429` 退避工单豁免超时，零模型消耗。
- **异步唤醒感知与非阻塞并发巡检**：通过异步 `readMacOsWakeTimeMsAsync`（`sysctl kern.waketime`）与持久化单调偏移识别休眠唤醒，叠加默认 `120s` 宽限期；探测阶段优先调用 `adapter.probeQuiescenceOnce` 并以有界并发（上限 `6`）执行，避免 `confirmQuiescence` 轮询阻塞整个巡检周期，探测完成后按序串行提交 CAS 对账。
- **CAS 对账与诊断熔断**：越过硬超时（默认 `30m`）或确认孤儿后，以 `(ticketId, assignmentId, generation)` CAS 置为 `needs_reconcile`（`agy-app` 享有 `60s` 静默宽限期）；若开启 AI 诊断，经全机并发 `1`、单工单冷却 `15m`、同指纹最多 `2` 次三阈值熔断器限流后才按 `roles.watchdog` 拉起只读排查。

---

## 4. 角色模型配置体系（`RoleModel`）

配置文件 `~/.config/super-agent/settings.json`（`0600`）支持按接入端与角色独立配置模型与推理档位，同时配置 `archiveRetentionDays`（默认 `14` 天热点视图归档折叠）与可选外部源轮询 `sources`（`GitHub` / `Gitea` 仓库列表与轮询间隔）；仓库公开代码默认将所有 `model` 设为 `null`（继承宿主默认模型）：

```ts
export interface RoleModel {
  provider?: string;
  model: string | null;
  reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max";
}

export interface SurfacePoolConfig {
  maxWorkers: number;              // 开源默认 8，多核本机可配 10
  adapter: "agy-app" | "agy-cli" | "codex-app-server";
  roles: {
    router: RoleModel;             // 推荐低推理档位
    worker: RoleModel;             // 高阶执行模型
    reviewer?: RoleModel;          // 可选跨池只读复核模型
    watchdog: RoleModel;           // 异常只读诊断模型
  };
}

export interface HostRoutingSettings {
  schemaVersion: number;
  listenPort?: number;
  defaultSurface: PoolKey;
  routing: "same-surface";
  guardrails: { maxExclusiveExec: number };
  archiveRetentionDays?: number;   // 默认 14（0 表示不折叠）
  sources?: {
    enabled: boolean;
    intervalMs?: number;
    targets: Array<{ kind: "github" | "gitea"; repo: string; baseUrl?: string; enabled?: boolean }>;
  };
  pools: Record<PoolKey, SurfacePoolConfig>;
}
```

- **三端对口路由与显式跨池 `Reviewer`**：交互指令默认按 `routing: "same-surface"` 路由；仅当建单显式传入 `role: "reviewer"`（`accessMode: "live_read"`）与 `targetPool` 时才进入指定复核池。
- **非撤销授权与策略重验**：升级 `Policy` 或修改配置不撤销有效执行期 `Mandate`；`queued` 或 `resume` 重入队列的工单在重调度时通过 `policy.revalidate` 校验新规则。单次任务交付策略 `gitDeliveryMode`（`local_only | push_pr | auto_merge_authorized`）存储于 `sa_ticket_index`。

---

## 5. 并发不变量、三态工作区锁与有序完工门禁

```text
Worker 提交 ready Report ─▶ 转入 verifying 中间态
  ├─ [1] 身份版本代次 CAS 核验 (assignmentId, generation, requirementsVersion [+ turnId])
  │      └─ 不匹配 ──▶ 标记 stale 并丢弃过期回执（无锁释放副作用）
  ├─ [2] Executor.confirmQuiescence 确权进程组退出与写句柄清零（先静默后验收，杜绝 TOCTOU）
  │      └─ 未静默/超时 ──▶ 转 needs_reconcile，保留现场与 write 锁待核对
  └─ [3] Coordinator 串行执行验收门禁（项目验证脚本 / 工作树检查 / 可选 Reviewer）
         ├─ 失败 ──▶ 标记 rejected（在重试额度内升代 generation+1 退回修复，否则转 failed / needs_reconcile）
         └─ 全部通过 ──▶ 原子置 completed、释放 AccessMode 租约与池运行槽、推进下游依赖 Ticket
```

- **防 Hold-and-Wait 死锁与三态租约**：同目录级别 `write` 隐式包含独占执行权，仅在进入第 `[3]` 步验收门禁时占用 `guardrails.maxExclusiveExec` 令牌，配合按 `seq` + 老化加权防饥饿调度根除死锁。未隔离 `worktree` 时 `write` / `exclusive_exec` 与并发 `live_read` 互斥；挂起等待 `Attention` 的脏 `write` 工单保留锁与工作树隔离安全。
- **四步停止确权**：`pause` / `cancel` 后，事务内先撤销授权（CAS 拒收后续输入）→ 发中断信号 → 清理进程并等待 `confirmQuiescence` 静默 → 静默后释放锁与运行槽，否则转入 `needs_reconcile` 保护现场。

---

## 6. 架构溯源与上游致谢

本项目的领域模型、核心状态机与多角色理念衍生自 [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT License，提交 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`）及设计文章《Super-agent 设计探索》（逐章对照见 [源头设计对照笔记](references/super-agent-design-exploration.md)）。

| 维度 | 上游 `dsh-superagent-prototype` | 本项目架构设计 |
|---|---|---|
| **核心词汇与状态机 (`src/core`)** | `Source`、`Trigger`、`Thread`、`Eval`、`Mandate`、`Ticket`、`Assignment`、`Executor`、`Outbox` | 100% 沿用原生概念与 `vendor/deepseek/core` 纯状态机边界 |
| **持久化账本与事务** | 单仓 `node:sqlite` JSON 聚合与 `Outbox` | WAL + `SAVEPOINT` 收敛单真源，`O(1)` 批量投影、两阶段派单与先静默后门禁 |
| **控制入口与观察界面** | `@deepseek-ai/dsh` + `Cordis` + Web Panel + `tmux` | 去 DSH 化：本地三端（`agy cli`/`app`、`codex cli`）+ `launchd` + `super-agent rex` 观察 |
| **Worker 端口与 `RoleModel`** | 面向 `dsh-superagent-router` / `worker` 预设 | 按三端对口分池：`AgyAppAdapter`、`AgyCliAdapter` 与 `CodexAppServerAdapter` 各自配置 `RoleModel` |
| **仓库支持与交付通道** | 绑定单一 `github.com` 仓库与 `gh` CLI | `SQLite sa_lease` 单一真源 + `<git-common-dir>/sa-lease.json` 只读镜像 + 可选 `worktree`，覆盖本地、`gh` 与 `tea` |
