# Super Agent 架构设计说明书

Super Agent 是面向 macOS 本机多终端工作流的异步多代理协调器。系统基于 DeepSeek 开源领域内核 `vendor/deepseek/core/`（MIT）构建，统一协调三个本地入口——**Antigravity 桌面应用（`agy app`）**、**Antigravity 终端（`agy cli`）**与 **Codex 终端（`codex cli`）**——在只读 `Router` 主控入口与单个常驻 `Coordinator` 守护进程下完成多仓并发拆单、工作区锁隔离、非阻塞巡检与 PR 交付。

领域核心词汇以 [GLOSSARY.md](../GLOSSARY.md) 为唯一真源，关键架构权衡见 [docs/adr/](adr/)。

---

## 1. 设计目标与刻意不做项

### 1.1 目标
1. **交互与外部事件**　三端默认直通。显式开启 `auto-route` 时，前台作为只读 `Router` 通过 `/mcp` 拆单。没有活跃前台时，只有明确允许预查的事件可发起只读评估。
2. **三端一一对口 `Worker` 与独立并发池**：在同一 `Executor` 端口下提供 `AgyAppAdapter`（`agy app`）、`AgyCliAdapter`（`agy cli`）与 `CodexAppServerAdapter`（`codex cli`）三个实现。各端维护独立并发池（开源默认每池 `8`，多核本机可配 `10 / 10 / 10`），互不饿死，并支持按 `router` / `worker` / `reviewer` / `watchdog` 角色配置 `RoleModel`。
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
   -> 命中订阅时按工单状态和权限走 Fast Path，外部评论不能恢复已暂停的写单
   -> 未订阅事件走 Slow Path 进入 Coordinator 评估或 Router Outbox
2. 研判拆单 (Router / Eval / Decision / Mandate / Ticket)
   交互主会话或后台 Assessor 完成 Gate + Assessment 研判
   -> 产出 accept Decision、不可变 Mandate 与带编号 Ticket（T-01..T-nn）
   -> 前台先拿到受理编号和状态，启动在后台进行
3. 两阶段分池派单 (Coordinator / Executor / Assignment / Worker)
   SQLite 事务落账并写 sa_engine_effect
   -> 事务外按 poolKey 调用对口 HostWorkerAdapter 拉起 Worker
   -> CAS 写入 running 与 sa_worker_handle
4. 挂起交互与非阻塞巡检 (Attention / Watchdog)
   Worker 需人类答复或审批时通过 /mcp/worker 创建 sa_attention 并走即时通道回投
   Watchdog 结合异步 kern.waketime 防误判，以有界并发 probeQuiescenceOnce 巡检并按代次对账
5. 有序静默门禁与回投交付 (Quiescence / 验收门禁 / OutboxRelay / Channel)
   ready Report 依次过 [1] 版本代次核验 -> [2] confirmQuiescence 静默确权 -> [3] 交付验收门禁
   -> 授权远端交付时先核对目标提交与 PR，完成后释放锁与槽位。回执按 Channel 投递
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
  - **合并与确认**　常规进展按 `ChannelRef` 合并 2 秒，发出前排除已撤回条目。中继按入口、会话和实际目录保留投递批次。Hook 写出后通过心跳发送 `ackOutbox`。SSE 客户端可在初始化时设置 `x-super-agent-outbox-ack: 1`，再通过心跳返回 `ackId`。断开或超时未确认会释放批次（普通客户端 5 秒，`inbox` 120 秒），消息仍为 `pending`。未选择显式确认的客户端在传输写出后记为 `sent`。该状态无法证明用户已读。
- **`Channel`、单真源租约与 `git worktree` 生命周期**：
  - Git 分支与 PR 交付封装 `gh`（GitHub）与 `tea` CLI（Gitea 未登录时读取 `~/.config/tea/config.yml` 或 `GITEA_TOKEN` 回退 REST 接口）。
  - **权威 `AccessMode` 租约与只读镜像**：SQLite `sa_lease` 表是全机目录 `AccessMode` 租约的唯一权威真源。工作区按 `(repoCommonDir, worktreePath)` 识别，`repoCommonDir` 通过 `git rev-parse --git-common-dir` 解析。提交后异步向 `<repoCommonDir>/sa-lease.json`（非 Git 目录向 `$SUPER_AGENT_HOME/leases/<sha256>.json`）写入只读诊断镜像。
  - **独立工作树**　显式请求隔离或同仓写入需要并发时，`Coordinator` 在后台准备 `git worktree`，将实际路径写入执行上下文和租约。交付回执包含工作树与分支。释放租约后仍保留现场，不能据工单终态推断工作树已回收。

### 3.2 `Router`（只读主会话与后台 `Assessor` 双通路）
- **路由与 `/direct`**　三端缺省策略为 `passthrough`，已有显式策略继续生效。启用自动路由后，Hook 识别后台 Worker，限制主会话直接写入及轮询。`/direct <任务>` 可申请单轮直通，租约有效期 5 分钟，在 Stop 或下一轮非 `/direct` 输入时撤销。
- **目录与会话**　前台传递当前工作目录。新窗口可看到同目录、同入口的在途工单和未投结果引用。查询这些引用不消费原窗口的 Outbox，也不代表执行权已迁移。
- **异步受理**　`sa_submit` 返回工单编号和状态。`PostToolUse` 提示主会话向用户报告受理并结束本轮。AGY 提示执行一次 `super-agent await-outbox` 监听整批工单，Codex 可在下一次心跳取回结果。仅在明确要求同步等待时使用 `sa_wait`。三端空闲时主动起轮仍待实测。
- **两分账与有效非缓存 Token**：会话级分账扣除历史基线，分别统计 `Router` 自耗与 `Worker` 池消耗，并通过 `computeEffectiveTokens` 单独核算净增有效非缓存 Token。
- **无人值守预查**　`Coordinator` 按 Thread 聚合同一范围的候选事件。来源明确允许预查、目录有效且没有活跃前台时，才允许只读评估。可忽略噪声、生成只读复核单或转人工，不能据此授权写入或外发。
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
    - `/events` 接收外部或本地事件。订阅命中时按工单状态和来源处理，评论不能代替人工审批。未命中时通知对应 Router，符合条件的事件可进入只读预查。
    - `/sources/poll` 由 [SourcePoller](../src/source-poller.ts) 轮询 GitHub 与 Gitea 评论。需要 `sources.enabled`、绝对目录 `workspace` 和 `allowedAuthors`。`precheck` 单独控制预查。游标按平台、实例、仓库与实际目录保存。无范围的旧游标不复用，首次只建立基线。跨实例同名仓库按返回的 `threadPrefix` 订阅。
    - `/router/heartbeat` 同步会话和用量，提供活跃工单、挂起 Attention 和未投结果引用。领取及 `ackOutbox` 确认必须匹配原 Channel 的入口、会话和实际目录。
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
- **诊断配额**　超时或孤儿探测按原代次核对，避免修改后续执行。`diagnoseStalls` 默认关闭。开启时仅派只读诊断，计入仍在执行的诊断单，不递归触发。全机并发 1，单工单冷却 15 分钟，同一指纹最多 2 次。独立 CLI `watchdog --observe` 只读查询 `/healthz` 和 SQLite。它能报告响应超时、等待、限流、慢进展和重复进展。离线观察者不能处置工单。

---

## 4. 角色模型配置体系（`RoleModel`）

配置文件 `~/.config/super-agent/settings.json` 支持按接入端与角色配置模型、推理档位、归档时间、轮询来源和验收命令。模型默认继承宿主。`verification` 以绝对目录为键，每条命令是可执行文件和参数构成的数组，执行目录跟随实际工作树。下面列出与本机路由和验收有关的字段。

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
  diagnoseStalls?: boolean;
  verification?: Record<string, string[][]>;
  sources?: {
    enabled: boolean;
    intervalMs?: number;
    local?: Array<{
      kind: 'issue' | 'ci' | 'chat' | 'email' | 'calendar'
      instance: string
      account: string
      workspace: string
      allowedAuthors: string[]
      precheck?: boolean
    }>
    targets: Array<{
      kind: "github" | "gitea"; repo: string; baseUrl?: string; enabled?: boolean;
      workspace?: string; allowedAuthors?: string[]; precheck?: boolean;
    }>;
  };
  pools: Record<PoolKey, SurfacePoolConfig>;
}
```

- **三端对口路由与显式跨池 `Reviewer`**：交互指令默认按 `routing: "same-surface"` 路由；仅当建单显式传入 `role: "reviewer"`（`accessMode: "live_read"`）与 `targetPool` 时才进入指定复核池。
- **非撤销授权与策略重验**：升级 `Policy` 或修改配置不撤销有效执行期 `Mandate`；`queued` 或 `resume` 重入队列的工单在重调度时通过 `policy.revalidate` 校验新规则。单次任务交付策略 `gitDeliveryMode`（`local_only | push_pr | auto_merge_authorized`）存储于 `sa_ticket_index`。

---

### 前台、来源与跨实例的权限边界

- **前台与执行位置**　`/router/foreground` 校验入口、实际工作区、工单和前台版本。接管在一个事务中更新当前会话、版本、转交历史和待投消息，撤销旧批次确认。Worker、Assignment、已投消息与原始授权保持原位。同目录可查看与控制分开。当前依赖本机受信的 Router 身份，未提供跨账号认证。
- **主动回报**　`inbox` 在忙时延后普通结果，Attention 等紧急消息可优先处理。受控 Codex 模式在起轮前核对实际目录、线程和空闲状态。读取同一线程的历史，以 Outbox 编号识别已有回复。新回报按只读权限启动，看到对应完成轮和公开回答后才确认。忙碌、连接更换或不明结果保留待投。终端输出和原生回复均无法证明用户已读。
- **本机来源**　`sources.enabled` 与 `sources.local` 指定允许的范围，`targets` 可为空数组。调用 `super-agent event --input <文件或->`，每次传一条 JSON。字段为 `source`、`instance`、`account`、`workspace`、`actorId`、`eventId`、`thread`、`text`。日程还需带时区的 `startsAt`、`endsAt` 和递增的 `sequence`，撤销用 `cancelled: true`。仅 CI 允许已配置的机器账号。以返回的 `thread` 订阅。重放时可指定 `draftFor` 从关联的只读完成报告生成本地草稿。
- **决定与历史**　`sa_memory` 在绑定入口、会话与实际目录内使用。`record` 需要 `topic`、`opId`、`sourceRef` 和 `text`，可传 `expiresAt`。`correct` 与 `revoke` 另核对 `expectedRevision`。`recall` 返回有效决定，`history` 保留历史版本。召回内容不能替代新的用户授权。
- **本机双实例**　双方须属于同一系统用户，分别指定私有实例目录 `--home`。源端 `exchange offer <接收实例绝对目录> T-01 <操作号>`，接收端 `exchange accept <源实例绝对目录> <授权号>`，再用 `exchange read <源实例绝对目录> <授权号>` 读取指定引用。源端 `exchange revoke <授权号>` 后禁止再次读取。双方 `exchange audit` 可查审计。无需共享底层会话和凭据。

## 5. 并发不变量、三态工作区锁与有序完工门禁

```text
Worker 提交 ready Report
  ├─ [1] 核对 Assignment、代次、线程、轮次、版本、未投输入与未决 Attention
  │      ├─ 不匹配时留存过期证据，保留占用
  │      └─ 匹配时保存候选报告并转入 verifying
  ├─ [2] Executor.confirmQuiescence 核实原执行状态
  │      ├─ 已知原生执行轮仍在进行时保留候选，待巡检续验
  │      └─ 缺适配器、证据冲突或无法确认退出时进入 needs_reconcile
  └─ [3] 按执行代次验收，前后复核依赖快照
         ├─ 项目验收失败时记录 rejected，按剩余额度重排或转 failed
         ├─ 远端交付前核对授权与实际验收提交，结果不明时保留请求供核对
         └─ 通过后原子置 completed，释放租约与运行槽，推进下游依赖
```

- **执行与租约**　等待人工答复时，只要原执行仍活跃，就保留运行槽和租约。Codex 原生审批通过 `attentionBridge` 答复原请求，断线时撤回。AGY App 无法追加时等原执行静默，AGY CLI 在原进程已确认退出后可将答复带入下一代。
- **停止与核对**　`pause` 和 `cancel` 先登记意图，再独立向原执行端请求停止。启动中取消也要等到取得句柄并确认退出。仍可能写入时保留租约，`needs_reconcile` 不能通过普通暂停、恢复或降级绕过。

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
