# Super Agent 架构设计说明书

Super Agent 是面向 macOS 本机多终端工作流的异步 AI 领班协调器，基于 DeepSeek 开源领域内核 `vendor/deepseek/core/`（MIT）构建，统一协调三个本地入口——**Antigravity 桌面应用（`agy app`）**、**Antigravity 终端（`agy cli`）**与 **Codex 终端（`codex cli`）**（底层对应 `agy` 与 `codex` 双宿主运行环境）——在同一只读主控入口与单个常驻 `Coordinator` 守护进程下完成多仓并发拆单、工作区锁隔离、异常巡检与 PR 交付。

领域核心词汇以根目录 [GLOSSARY.md](../GLOSSARY.md) 为唯一真源，关键架构权衡见 [docs/adr/](adr/)。

---

## 1. 设计目标与刻意不做项

### 1.1 目标
1. **双通路 `Source` 与只读 `Router`**：统一接入 `agy app`（含 MCP App 侧栏面板）、`agy cli` 与 `codex cli`；交互场景支持本地 `Policy` 自动路由门控（`auto-route` 态下由前台主会话自动挂载为只读 `Router` 经 `/mcp` 拆单、同轮 `sa_wait` 等待或审批，切回 `passthrough` 态即退回纯原生），无人值守事件触发时由 `Coordinator` 经 `Engine.Assessor` 按 `roles.router` 拉起一次性只读评估会话。
2. **三端一一对口 `Worker` 与独立并发池**：在同一 `Executor` 抽象端口下提供 `agy app` → `AgyAppAdapter`、`agy cli` → `AgyCliAdapter`、`codex cli` → `CodexAppServerAdapter` 三个对口实现；各端维护独立并发池（开源默认每池 `8`，多核本机可配 `10 / 10 / 10`），互不阻塞，且支持按 `router` / `worker` / `reviewer` / `watchdog` 角色配置 `RoleModel`。
3. **跨托管多仓库隔离与 PR 交付**：同一工作区语义覆盖纯本地目录、GitHub（`gh`）与自建 Gitea（`tea` CLI，未登录时读取 `~/.config/tea/config.yml` 或 `GITEA_TOKEN` 回退 Gitea REST pulls 接口）；以 SQLite `sa_lease` 维护权威 `live_read` / `exclusive_exec` / `write` 三态 `AccessMode` 租约，向 `<git-common-dir>/sa-lease.json` 输出单向只读诊断镜像，并支持可选 `git worktree` 隔离并发。
4. **独立进程保活与无劫持观察**：`Coordinator` 由 macOS 用户级 `launchd` 常驻保活（内置确定性巡检并辅以 `launchd` 轻量只读 `Watchdog` 探活）；`super-agent rex` 驱动外部多终端复用器 `rex` 作为纯只读观察窗分屏展示工单态势与 `Worker` 输出流，替代易与输入法和图形端冲突的薄 PTY 包装器（即拦截标准输入输出热键的伪终端包装层）与 `tmux`。

### 1.2 刻意不做项
- 不依赖 `@deepseek-ai/dsh`、`Cordis` 或 `tmux`。
- 不引入集中式云端状态库或跨账号共享远端锁。
- 不替人类默认开启远端仓库 Auto-Merge，不绕过目标仓库权限与审批检查。

---

## 2. 架构全景图与端到端流转

![Super Agent 多端多仓协调架构](assets/architecture.svg)

> 交互式版本（支持节点检索、缩放与动效切换）：[docs/assets/architecture.html](assets/architecture.html)。

```text
1. 采集入队 (Source/Trigger/Thread)
   用户从 agy app / agy cli / codex cli 经 /mcp（或 CLI）发指令 -> Coordinator 内置 source:local 转为不可变 Trigger 并追加到对应 Thread
2. 研判拆单 (Router/Eval/Decision/Mandate/Ticket)
   交互主会话或后台 Assessor 完成 Gate + Assessment 研判 -> 产出 accept Decision、不可变 Mandate 与带编号 Ticket（T-01..T-nn）
3. 两阶段分池派单 (Coordinator/Executor/Assignment/Worker)
   SQLite 事务落账并写 sa_engine_effect -> 事务外按来源 poolKey 调用对口 HostWorkerAdapter 拉起 Worker -> CAS 写入 running 与 sa_worker_handle
4. 挂起交互与巡检 (Attention/Watchdog)
   Worker 需要人类答复或审批时通过 /mcp/worker 创建 sa_attention 并走即时通道回投；Watchdog 结合 kern.waketime 防误判并按代次对账
5. 有序静默门禁与回投交付 (Quiescence/验收门禁/Outbox/Channel)
   ready Report 依次过 [1] 版本与代次核验 -> [2] confirmQuiescence 静默确权 -> [3] 交付验收门禁 -> 原子释放锁与槽位，Outbox 按 ChannelRef 原路回投，Channel 提交 PR
```

---

## 3. 核心领域概念与模块契约

系统复用 `vendor/deepseek/core/` 的五个零外部依赖内核部件（`Intake`、`Evals`、`Tickets`、`Assignments`、`Replies`）及端口契约（`Ports`），其核心对象基数与状态演化约定如下：

| 对象 / 部件 | 核心职责 | 基数与演进边界 |
|---|---|---|
| `Intake` / `Trigger` / `Thread` | 不可变外部事件按 `Thread` 序列串行归档 | `Thread 1:N Trigger`；同一 `Thread` 同时仅允许一个活跃 `Eval` |
| `Evals` / `Decision` / `Mandate` | `Gate`（来源鉴权）+ `Assessment`（语义研判）产出裁决 | `Eval -> Decision`；`accept` 为每张 `Ticket` 生成不可变 `Mandate` |
| `Tickets` / `Ticket` / `Assignment` | `Ticket` 承载需求版本、`dependencies` 与运行策略；`Assignment` 为单轮执行实例 | `Ticket 1:N Assignment`；每次重启、恢复或权限重构递增工单内单调 `generation`（`1..k`） |
| `Replies` / `Report` / `Attention` / `Outbox` | 结构化进展/完工结论、需人类拍板的阻塞项及对外回投账本 | `Assignment -> Report / Attention`；`Outbox` 按精确 `ChannelRef` 原路发送 |

### 3.1 `Source` 与 `Channel`（内置多端入口 + 双托管交付）
- **`source:local` 内置入口适配与兼容**：`source:local` 驻留在 `Coordinator` 进程内部，将 HTTP MCP 与本地 CLI 请求标准化为 `Trigger`（将原型 `src/domain.ts` 中的 `'local'` / `'local-event'` 映射为 `"local:<surface>"` 与 `"local-event:<workspace>"`）。
- **`Outbox` 回投、2 秒合并与撤回安全**：`sa_outbox` 完整实现 `vendor/deepseek/core/ports.ts` 的 `ReplyStatus = 'pending' | 'sent' | 'dropped'` 三态：
  - **即时阻断通道**：`Attention` 提问/安全审批请求及工单终态 `failed` / `needs_reconcile` 告警绕过合并延迟立即投递。
  - **2 秒引用合并窗口**：常规进度/中间汇报按 `ChannelRef` 在内存中做 2 秒防抖合并，**缓冲区仅存储消息 ID 列表**；刷出时进入 `Store.atomic()` 回查 `sa_outbox`，仅拼接仍为 `'pending'` 的条目并原子标记为 `'sent'`（已被 `outbox.withdraw(id)` 标为 `'dropped'` 的旧提示自动跳过，消除撤回竞态）。当客户端关闭不在线时，消息保留在 `'pending'` 态等待重连后送达。
- **`Channel`、单真源租约与 `git worktree` 生命周期**：
  - Git 分支与 PR 交付统一封装 `gh`（GitHub）与 `tea` CLI（Gitea 未登录时读取 `~/.config/tea/config.yml` 或 `GITEA_TOKEN` 回退 Gitea REST pulls 接口）。远端 Issue/PR `@agent` 通知轮询仅作未来可选扩展方向，不在本阶段预置占位接口。
  - **权威 `AccessMode` 租约与只读镜像**：SQLite `sa_lease` 表是全机目录 `AccessMode` 租约的**唯一权威真源**；工作区身份按 `(repoCommonDir, worktreePath)` 识别，其中 `repoCommonDir` 通过 `git rev-parse --git-common-dir` 解析（规避派生 `git worktree` 中 `.git` 为文本文件导致的 `ENOTDIR` 错误）。提交后异步向 `<repoCommonDir>/sa-lease.json`（非 Git 目录向 `$SUPER_AGENT_HOME/leases/<sha256>.json`）写入单向只读诊断镜像，外部文件崩溃残留不影响调度正确性。
  - **`git worktree` 分配与回收**：当建单显式传入 `isolateWorktree: true`，或同一 `repoCommonDir` 同时存在 2 张以上处于运行态的 `write` 工单时，`Channel` 自动在 `$SUPER_AGENT_HOME/worktrees/<repoHash8>/<ticketId>-g<generation>` 检出语义分支；工单顺利提交 PR 或被 `cancel` 且工作树干净后自动回收该 worktree，若携带未提交现场进入 `needs_reconcile` 则保留现场供人工核对。

### 3.2 `Router`（只读主会话与后台 `Assessor` 双通路）
- **交互主通路（前台只读 `Main Session` 与自动路由门控）**：面向当前工作目录或无目录会话的 `agy app` / `agy cli` / `codex cli` 可经 `Auto-Route Gate`（`auto-route` vs `passthrough`）切换：开启后经双宿主生命周期 Hook 识别并豁免后台 `Worker` 身份，使前台会话在每轮发话前登记为 `sa_router_session` 并强制通过 `/mcp`（`sa_submit` / `sa_follow` / `sa_wait` / `sa_resolve_attention`）拆单与同轮等待回传，同时保留仅查 `Router` 自身协调 Token（扣除基线）+ 派生 `Worker` Token 的两分账汇总。
- **非交互旁路（`Engine.Assessor`）**：当后台 `event` 触发且无活跃前台主会话承接时，`Coordinator` 通过 `Engine` 的 `Assessor.request` 接口，使用 `settings.defaultSurface` 对应池的 `roles.router` 模型拉起一次性只读评估会话，调用 `decide` 完成自动研判。
- **按引用分页召回**：延续并扩展 `Domain.read(ref, { offset, limit })`（常称 `Inline & Spill` 召回模式）：主返回体仅内联短摘要，超长需求、命令输出与原始证据落库并在需要时按 `Event → Thread → Ticket → Assignment → Report → Evidence` 链式分页展开。

### 3.3 `Coordinator`（单守护进程、`SAVEPOINT` 收敛与 HTTP MCP 安全契约）
- **账本收敛（消除双表冗余）**：Phase M1 移除原型 `src/domain.ts` 中与 `sa_aggregate` 重复的 9 张 `sa_local_*` 影子表，统一由 `Store` 在单一 `node:sqlite`（WAL + `FULL` 同步）库内维护 `sa_aggregate`、`sa_trigger_thread`、`sa_engine_effect`、`sa_engine_event` 与 4 张规范化索引/运行表：
  - `sa_ticket_index`：承载 `surface`、`pool_key`、`status`、`access_mode`、`requirements_version`、`isolation_mode` 与依赖关系索引（将历史 `'read'` 迁为 `'live_read'`）；
  - `sa_worker_handle`：持久化 `(ticket_id, assignment_id, generation)`、外部句柄、`pid`/`pgid` 与 `launch_attempt_id`；
  - `sa_attention`：原生提问/安全审批独立表（`id, ticket_id, assignment_id, generation, kind ['question'|'approval'], prompt, options_json, status ['pending'|'resolved'|'expired'|'withdrawn'], response_json, expires_at`）；
  - `sa_lease`：`repo_common_dir`、`worktree_path`、`ticket_id`、`assignment_id`、`mode` 唯一目录租约表。
- **`Store.atomic()` 修正与两阶段防裂脑派单**：
  - `Store.atomic()` 外层采用 `BEGIN IMMEDIATE`、嵌套层使用 `SAVEPOINT`；异常捕获分支显式检查 SQLite `db.isInTransaction` 状态后再调整嵌套深度，杜绝 `ROLLBACK` 失败导致状态错位。（注：`Engine.evaluateDue()` 按每个 `Thread` 与 `Ticket` 提交边界清晰的独立短事务。）
  - **严格两阶段异步 `Executor` 调度**：严禁在 `Store.atomic()` 事务块内执行任何外部进程拉起或网络 I/O。派单严格遵循：1) 事务内将 `Assignment` 置 `launching` 并写入持久化 `launch_attempt_id`；2) 事务外调用 `HostWorkerAdapter.startAssignment`，立即将句柄写入 `sa_worker_handle`；3) 以 `(assignmentId, generation, launch_attempt_id)` 做原子 CAS 切入 `running` 并删除 `sa_engine_effect('launch')`。`deliverInput` 同样采用 `attemptId` 幂等确权后再删除 `sa_engine_effect('delivery')`。守护进程重启恢复时优先读取 `sa_worker_handle` 对外部句柄查活与静默核对，消灭双写脑裂与永久卡死窗口。
- **本机目录布局、`SUN_LEN` 短路径 Socket 与统一 CLI**：
  - `$SUPER_AGENT_HOME` 默认 `~/.local/state/super-agent/`（权限 `0700`，存放 `state.sqlite`、`auth.token`、`leases/`、`worktrees/`、`logs/`）；配置文件位于 `~/.config/super-agent/settings.json`（权限 `0600`）。并行开发与隔离测试可通过环境变量 `$SUPER_AGENT_HOME` 与独立监听端口启动全物理隔离实例。
  - **Unix Socket 路径防超限**：`events.sock`（只读事件流）与 `codex.sock`（私有 `codex app-server`）统一放置于 `${TMPDIR:-/tmp}/sa-<uid>-<homeHash8>/`（权限 `0700`，路径严格低于 80 字节，避免 macOS 104 字节 `sockaddr_un.sun_path` `ENAMETOOLONG` 并隔离多 `$SUPER_AGENT_HOME` 实例）。
  - **统一主命令 `super-agent`**：放弃注册系统易冲突的短别名并避免修改 `/usr/sbin` 路径优先级，主命令固定为 `super-agent`：支持 `daemon`、`install-launchd`、`install-hooks`、`on` / `off` / `policy`、`watchdog --once`、`status [--all]`、`read <ref>`、`pause|cancel|resume <ticketId>`、`approve <attentionId> [--allow|--deny|--reply <text>]` 以及 `rex`（订阅 `events.sock` 的 JSON-lines `snapshot` + 单调 `seq` 增量事件帧与日志流，驱动外部 `rex` 终端复用器分屏）。
- **环回 Streamable HTTP MCP 拓扑、鉴权与防串台规则**：
  - **单进程分端点服务**：全机由 `launchd` 运行 1 个 `Coordinator` 进程，在 `http://127.0.0.1:<port>` 提供标准 Streamable HTTP MCP。`agy cli`、`agy app`（`mcp_config.json` `"url"`）与 `codex cli`（`config.toml` `url`）直连该进程，无需任何 `stdio` MCP 桥接子进程，任意前端关闭不中断后台任务。
  - **双端点严格分权与 HTTP 安全校验**：
    - `POST/GET/DELETE /mcp`：暴露只读 `Router` 工具集（`sa_submit`、`sa_follow`、`sa_wait`、`sa_status`、`sa_read`、`sa_control`、`sa_resolve_attention`、`sa_policy`、`sa_open_panel`）与交互面板资源 `ui://super-agent/panel.html`；强制校验 `Authorization: Bearer <auth.token>`、严格 `Host === 127.0.0.1:<port>` 与本地非浏览器 `Origin` 白名单（拦截 DNS Rebinding 与跨站 CSRF）。
    - `POST /router/heartbeat`：供双宿主本地 Hook 以同一环回 Bearer 鉴权同步 `Router` 会话状态与自身增量 Token 用量，并内联返还活跃工单与挂起 `Attention`。
    - `POST /mcp/worker`：仅暴露 `Worker` 回调工具（`sa_worker_progress`、`sa_worker_attention`、`sa_worker_report`），路由层物理移除全部 `Router` 控制工具；鉴权使用硬绑定 `(ticketId, assignmentId, generation)` 的短期随机令牌，通过受限 `0600` 临时凭证文件或初始化通道传递（禁止写入进程 CLI 参数），一旦该 `generation` 终止立即吊销。
  - **会话绑定与同 UID 边界坦诚声明**：`ChannelRef` 完整填充为 `{ source: "local:<surface>", thread: "<clientSessionId>", address: { surface, clientSessionId, workspace } }`，在 MCP 握手与首报调用时与服务端 `Mcp-Session-Id`（桌面端多标签共享连接时辅以显式会话键）强绑定；守护重启导致 `Mcp-Session-Id` 失效时按 MCP 2025-03-26 规范返回 HTTP `404` 触发客户端自动重握，严防 `Outbox` 与 `Attention` 跨窗口串台。边界声明：`CodexAppServerAdapter` 通过 Seatbelt 阻断读取 `$SUPER_AGENT_HOME/auth.token`，而共享本机同 UID 的桌面端 `AgyAppAdapter` 与未沙箱化的本地构建脚本处于同一用户安全域内，短期令牌与路由分权防意外越权与串台而不防本机同 UID 恶意程序。
  - **AGY 桌面与 CLI 数据目录隔离**：桌面 `agy app` 使用 `~/.gemini/antigravity`；`agy cli` `Worker` 固定向 `agy acp` 传入相对目录名 `--gemini-dir .gemini --app-data-dir antigravity-cli` 并显式保底非空 `HOME` 环境变量，稳定解析至 `~/.gemini/antigravity-cli`（`agy 1.5.28+` 语言服务拒绝绝对路径 `--app-data-dir`），二者互不抢锁且零污染目标仓库工作树。

### 3.4 `Executor` 与三端对口 `Worker` 池
`Coordinator` 的异步调度器消费 `sa_engine_effect` 中的 `'launch'` / `'delivery'` / `'stop'` 意向，驱动满足以下完整契约的 `HostWorkerAdapter` 按池键 `poolKey`（`agy-app` / `agy-cli` / `codex-cli`）独立核算配额（开源默认每池 `8`，多核本机可设 `10 / 10 / 10`；单池满载仅 `continue` 跳过同池单而不阻塞另两端），统一施加全机 `guardrails.maxExclusiveExec`（默认 `4`）与同宿主 `429` 协同退避：

```ts
export type AccessMode = "live_read" | "exclusive_exec" | "write";
export type AgentRole = "router" | "worker" | "reviewer" | "watchdog";
export type PoolKey = "agy-app" | "agy-cli" | "codex-cli";

export interface LaunchContext {
  readonly ticketId: string;
  readonly assignmentId: string;
  readonly generation: number;
  readonly role: AgentRole;
  readonly accessMode: AccessMode;
  readonly repoCommonDir: string;
  readonly workspaceDir: string;          // 原目录、隔离 git worktree 绝对路径，或无目录哨兵 "sa:no-workspace"
  readonly instructions: string;
  readonly workerMcpUrl: string;          // http://127.0.0.1:<port>/mcp/worker
  readonly workerTokenPath: string;       // 0600 短期凭证文件路径（不经 argv 传递）
}

export interface WorkerHandle {
  readonly adapter: "agy-app" | "agy-cli" | "codex-app-server" | "memory";
  readonly assignmentId: string;
  readonly generation: number;
  readonly hostSessionId: string;         // 桌面对话 ID / ACP 会话 ID / Codex threadId
  readonly pgid?: number;                 // 仅独立派生子进程适配器记录
}

export interface WorkerInput {
  readonly attemptId: string;
  readonly kind: "follow" | "event" | "note" | "attention_reply";
  readonly text: string;
  readonly requirementsVersion: number;
}

export interface DeliveryAck {
  readonly attemptId: string;
  readonly accepted: boolean;
  readonly hostTurnId?: string;
}

export interface QuiescenceState {
  readonly quiescent: boolean;
  readonly reason?: string;
  readonly remainingPids?: number[];
}

export interface HostWorkerAdapter {
  readonly adapter: WorkerHandle["adapter"];
  startAssignment(ctx: LaunchContext, roleModel: RoleModel): Promise<WorkerHandle>;
  deliverInput(handle: WorkerHandle, batch: WorkerInput[]): Promise<DeliveryAck>;
  requestStop(handle: WorkerHandle, reason: string): Promise<void>;
  confirmQuiescence(handle: WorkerHandle): Promise<QuiescenceState>;
}
```

- **`AgyAppAdapter`（对口 `agy app`）**：通过 `$ANTIGRAVITY_LS_ADDRESS` 发现桌面端公开本地 `product.v1.ConversationService`（Connect HTTP+JSON：`CreateConversation`、`GetConversation`、`ListConversations`、`UpdateConversation`）在对应工作区下创建带 `super-agent` 分组标签的桌面原生后台对话，配合 `/mcp/worker` 上报进度与结果，可在左侧栏直接查看与接管；`confirmQuiescence` 通过 `GetConversation` 确认轮次处于空闲/终态且由该单显式派生的追踪辅助子进程已退出（严禁杀死共享桌面进程，也不因 `tsserver` 等无关 IDE 常驻进程死锁仓库）。
- **`AgyCliAdapter`（对口 `agy cli`）**：统一使用 `agy acp --stdio --gemini-dir .gemini --app-data-dir antigravity-cli` 配合显式非空 `HOME` 环境变量（解析至 `~/.gemini/antigravity-cli`；`agy 1.5.28+` 拒绝绝对路径 `--app-data-dir`），以独立进程组（`detached: true`）拉起，在 `session/request_permission` 拦截只读/无目录写操作、关闭递归派单，支持终端 `agy --conversation <id>` 接管；`confirmQuiescence` 在 `verifying` 收尾先优雅关闭主 `child.pid` 后，再依据持久化 `pgid` 非破坏性探测 `-pgid` 确认整个进程组彻底退出与目录写句柄释放。
- **无目录会话（`sa:no-workspace`）边界**：仅对 `agy-app` 与 `agy-cli` 两池开放（单一能力表 `POOL_SUPPORTS_NO_WORKSPACE`，`codex-cli` 不开放）；`AgyAppAdapter` 在无目录会话中省略 `projectId`/`environmentId` 并打 `['super-agent', 'no-workspace']` 标签，`AgyCliAdapter` 固定以 `0o555` 只读静态空目录 `${socketDir}/empty` 作为 `cwd`；无目录工单恒锁定 `live_read` 访问模式与 `local_only` 交付模式，双向禁止与物理目录工单建立跨作用域依赖（无目录工单之间允许互相依赖并在启动指令中内联上游报告摘要），且免写 `sa_lease` 真并发执行。
- **`CodexAppServerAdapter`（对口 `codex cli`）**：托管单个受管私有 `codex app-server`（运行于上述短路径 `codex.sock`，握手开启 `experimentalApi: true`），通过 `turn/start` 与 `turn/steer` 投递初始指令与增量输入；枚举外部可写 MCP 并逐项禁用后调用 `mcpServerStatus/list` 断言；按 `AccessMode` 装配 per-assignment Seatbelt 沙箱（仅放行目标 `workspaceDir` 与必要的 Git worktree 元数据目录，显式拒绝读取 `$SUPER_AGENT_HOME/auth.token`；权限升级时停旧轮另起新 `Assignment` 与新线程）；将原生命令审批桥接为 `sa_attention`；支持终端 `codex resume <threadId>` 接管；`confirmQuiescence` 通过 RPC `turn/interrupt` 完成回执叠加清理带 `SA_ASSIGNMENT_ID` 标签的受控子进程确认静默。
- **`InMemoryExecutorAdapter`**：用于单进程内存 SQLite 回归测试验证两阶段派单、分池隔离、死锁预防与崩溃恢复不变量。

### 3.5 `Watchdog`（休眠鲁棒巡检与熔断恢复）
- **运行形态与零开销豁免**：确定性健康巡检随 `Coordinator` 定时调度运行，并辅以 `launchd` 轻量只读探活入口 `super-agent watchdog --once`；等待人工答复 `Attention` 与处于同宿主 `429` 退避中的工单完全豁免超时，零模型 Token 消耗。
- **macOS 合盖与 DarkWake 防误判**：将心跳单调偏移持久化落盘，并读取系统内核参数 `kern.waketime`（`sysctl`）识别硬件刚唤醒与 DarkWake 窗口（不单纯依赖会随重启归零的内存差值），唤醒后自动叠加默认 `120s` 宽限期，彻底消除整批活跃工单并发误判。
- **CAS 对账与诊断熔断**：仅当越过可配置硬超时（默认 `30m` 无进展）或连续同因失败超过阈值时，先确定性以 `(ticketId, assignmentId, generation)` CAS 向 `Coordinator` 发起 `needsReconcile` 对账；若开启只读 AI 诊断，由严格熔断器限流（全机最大并发 `1`、单工单冷却 `15m`、同错误特征最多诊断 `2` 次）后才按所在池 `roles.watchdog` 拉起只读排查。

---

## 4. 角色模型配置体系（`RoleModel`）

参考 `Policy` 与角色装配解耦原则（允许按角色独立覆盖选型且不破坏既有未完成工单授权），本项目定义三端对口分池配置接口；配置文件 `~/.config/super-agent/settings.json`（`0600`）全部字段如下：

```ts
export interface RoleModel {
  provider?: string;
  model: string | null;            // null 表示继承对应宿主 CLI 默认模型
  reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max";
}

export interface SurfacePoolConfig {
  maxWorkers: number;              // 单池并发上限（开源默认 8，多核本机可设 10）
  // 说明：poolKey "codex-cli" 统一映射到 adapter "codex-app-server"
  adapter: "agy-app" | "agy-cli" | "codex-app-server";
  roles: {
    router: RoleModel;             // 后台 Assessor 自动研判及本端拆单建议模型
    worker: RoleModel;             // 默认工单执行模型（支持按 Ticket 覆盖）
    reviewer?: RoleModel;          // 可选只读复核模型（支持显式指定跨池复核）
    watchdog: RoleModel;           // 异常只读诊断模型（受 3.5 熔断器约束）
  };
}

export interface HostRoutingSettings {
  schemaVersion: number;
  listenPort?: number;             // 环回 HTTP MCP 监听端口（默认自动选择固定本机端口）
  defaultSurface: PoolKey;         // 无交互源头的后台事件默认承接池
  routing: "same-surface";         // 默认严格对口：app->app, cli->cli, codex->codex
  guardrails: {
    maxExclusiveExec: number;      // 全机重构建/验收并行护栏（默认 4）
  };
  gitea?: {
    baseUrl?: string;              // tea 未登录时 Gitea REST 回退基址
  };
  pools: Record<PoolKey, SurfacePoolConfig>;
}
```

- **三端一一对口路由与显式跨池 `Reviewer` 闭环**：交互指令默认按 `routing: "same-surface"` 严格路由至发起入口对应池；仅当建单参数显式传 `targetPool` 与 `role: "reviewer"`（`accessMode: "live_read"`，例如由只读 `Reviewer` 在验收门禁阶段跨端复核代码差异并输出 `Report.accepted`）时，才允许进入指定复核池执行而不占用原端并发配额。
- **开源继承默认与本机私有覆盖**：仓库公开代码与默认模板将全部 `model` 设为 `null`，不在公开仓内硬编码模型代号；本机通过 `~/.config/super-agent/settings.json` 私有覆盖各宿主各角色选型。
- **非撤销授权、策略重验与交付策略分层**：修改配置或升级 `Policy` 版本时，与上游 `policyVersion` 语义一致——**不撤销**既有处于有效执行期的 `Mandate`；但对仍在排队尚未开跑（`queued`）或经人工 `resume` 重入队列的工单，由 `policy.revalidate` 在重调度时校验新规则约束。单次任务的 Git 交付终点（`gitDeliveryMode: "local_only" | "push_pr" | "auto_merge_authorized"`）作为本地 `Ticket` 扩展元数据落入 `sa_ticket_index`（确保不修改不可变的 `vendor/deepseek/core/` 内核 `Mandate` 类型）。
- **宿主全局规则与技能协同边界**：`Executor` 拉起本地 `Worker` 时自动复用宿主用户级编码规范、安全守卫与验证技能（含 `work-eval` / `doc-maintenance` / `app-acceptance`）；`Router` 与 `Watchdog` 强制锁定在只读职责分支，不触发写计划文件或 Git 写操作。

---

## 5. 并发不变量、三态工作区锁与有序完工门禁

```text
Worker 提交 ready Report ─▶ 转入 verifying 中间态
  ├─ [1] 身份版本代次 CAS 核验 (assignmentId, generation, requirementsVersion [+ 可选/回填 turnId])
  │      └─ 不匹配 ──▶ 标记 stale 并丢弃过期回执（无锁释放副作用）
  ├─ [2] Executor.confirmQuiescence 确权进程组退出与写句柄清零（先静默后验收，杜绝 TOCTOU）
  │      └─ 未静默/超时 ──▶ 转 needs_reconcile，保留现场与 write 锁待核对
  └─ [3] Coordinator 串行执行验收门禁（项目验证脚本 / 工作树检查 / 可选 Reviewer）
         ├─ 失败 ──▶ 标记 rejected（在重试额度内升代 generation+1 退回修复，否则转 failed / needs_reconcile）
         └─ 全部通过 ──▶ 原子置 completed、释放 AccessMode 租约与池运行槽、推进下游依赖 Ticket
```

- **严格先静默后验收及 `Domain` Bug 修复基线**：Phase M1 必须修正原型 `src/domain.ts` 中两项缺陷——1) 禁止 `needs_reconcile` 状态的工单调用 `complete()` 直接跳过静默与验收门禁；2) 对非 Codex 适配器或回执早于 `setTurn()` 到达的场景允许在 `(assignmentId, generation)` 强一致前提下补齐或豁免 `turnId`，避免合法完工被误判为 `stale` 丢单。
- **防 Hold-and-Wait 死锁与三态租约兼容规则**：
  - 同目录级别，`write` **隐式包含**该目录独占执行权（持 `write` 者可在自身 `workspaceDir` 内直接跑单测，仅在调用重构建/验收命令或进入第 `[3]` 步验收门禁时占用 `guardrails.maxExclusiveExec` 计数令牌，不再对同一工单要求二次升级并互斥持有两套 `AccessMode` 租约），配合按 `seq` + 老化加权防饥饿调度，从机制上根除 Hold-and-Wait 死锁。
  - 同一原目录（未隔离 `git worktree` 时）`write` / `exclusive_exec` 与并发 `live_read` 互斥（或在干净 `HEAD` worktree 快照上读取），避免在代码改造与 `rebase` 中途发生文件撕裂或 `.git/index.lock` 争抢。
  - **等待态与脏工作树分离**：`waiting_dep` 队列前单不持写锁、释放运行槽；轮次已结束并挂起等待 `Attention` 的工单虽然释放池运行槽，但若工作树已有未提交脏改写，非 worktree 模式下保留 `write` 锁并设置超时自动转 `paused`/提醒，启用 `isolateWorktree` 时则仅锁其专属 worktree 目录而完全不阻塞原仓其余队列。
- **四步停止与中断确权**：人工发出 `pause` / `cancel` 后，事务内先撤销继续授权（携带 `(assignmentId, generation)` CAS 拒收后续输入）→ 向宿主发送中断信号 → 按适配规则清理进程与等待静默 → `confirmQuiescence` 返回静默后方释放 `write` 锁与运行槽，否则转入 `needs_reconcile` 保护现场。

---

## 6. 架构溯源与上游致谢

本项目的领域模型、核心状态机与多角色理念直接借鉴并基于 DeepSeek Harness Team 开源的 [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT License，固定版本提交 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`）及其架构文章 *Exploring Super-agent Design*。`vendor/deepseek/core/` 完整保留上游 MIT 许可与版权声明。

| 维度 | 上游 `dsh-superagent-prototype` | 本项目架构设计 |
|---|---|---|
| **核心词汇与状态机 (`src/core`)** | `Source`、`Trigger`、`Thread`、`Eval`、`Mandate`、`Ticket`、`Assignment`、`Executor`、`Outbox` | 100% 沿用原生概念与 `vendor/deepseek/core` 纯状态机边界 |
| **持久化账本与事务** | 单仓 `node:sqlite` JSON 聚合与 `Outbox` | WAL + `SAVEPOINT` 收敛单真源，两阶段派单、`generation` CAS 与先静默后门禁解锁 |
| **控制入口与观察界面** | `@deepseek-ai/dsh` + `Cordis` + Web Panel + `tmux` | 去 DSH 化：本地三端（`agy cli`/`app`、`codex cli`）+ `launchd` + `super-agent rex` 观察 |
| **Worker 端口与 `RoleModel`** | 面向 `dsh-superagent-router` / `worker` 预设 | 按三端对口分池：`AgyAppAdapter`、`AgyCliAdapter` 与 `CodexAppServerAdapter` 各自配置 `RoleModel` |
| **仓库支持与交付通道** | 绑定单一 `github.com` 仓库与 `gh` CLI | `SQLite sa_lease` 单一真源 + `<git-common-dir>/sa-lease.json` 只读镜像 + 可选 `worktree`，覆盖本地、`gh` 与 `tea` |

---

## 7. 分阶段实施路线

- **Phase M1（`Coordinator` 与 `Watchdog` 底座）**：收敛 `Domain` + `Store` 消除 9 张旧影子表，落地 `sa_ticket_index` / `sa_worker_handle` / `sa_attention` / `sa_outbox` / `sa_lease`、两阶段派单、`(assignmentId, generation)` CAS、三池配额与有序完工门禁，接入基于 `kern.waketime` 的 `Watchdog` 与 `launchd` 常驻框架，并通过 `InMemoryExecutorAdapter` 跑通全量并发与崩溃恢复测试。
- **Phase M2（三宿主对口 `Executor` 适配器与 `RoleModel` 装配）**：实现 `AgyAppAdapter`、`AgyCliAdapter`（相对目录名 `--gemini-dir .gemini --app-data-dir antigravity-cli` 配合显式 `HOME` 环境变量解析至 `~/.gemini/antigravity-cli`）与 `CodexAppServerAdapter`（短路径 `codex.sock` + Seatbelt 隔离 `auth.token`），打通按角色注入 `RoleModel`、只读边界与 `Quiescence` 清理。
- **Phase M3（GitHub & Gitea 双托管 `Channel` 交付）**：落地 `git-common-dir` 归一化与 `<git-common-dir>/sa-lease.json` 单向只读镜像、`$SUPER_AGENT_HOME/worktrees/` 隔离与自动回收，以及 `gh` / `tea` 分支与 PR 创建闭环。
- **Phase M4（三端控制面与 `Rex` 观察集成）**：完成 `/mcp`（含 `Host`/`Origin`/Bearer 校验与 `Mcp-Session-Id` 防串台）与 `/mcp/worker`、`super-agent` CLI、`agy app` MCP App 看板 `ui://super-agent/panel.html`、`codex cli` 状态栏以及 `events.sock` + `super-agent rex` 分屏观察器。
