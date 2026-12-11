# Super Agent 架构设计说明书

本文档说明 Super Agent 的系统架构、原生概念映射、接口接缝、`RoleModel` 配置体系及并发安全不变量。领域核心词汇以根目录 [GLOSSARY.md](../GLOSSARY.md) 为唯一真源，关键架构权衡见 [docs/adr/](adr/)。

---

## 1. 设计目标与刻意不做项

### 1.1 目标
1. **三端一致 `Source` 与 `Router` 入口**：统一接入 `agy cli`、`agy app`（含 MCP App 侧栏面板）与 `codex cli`；任意入口提交、拆单、追问、审批或接管时，均面向同一只读 `Router`（`Main Session`）与后台 `Coordinator`。
2. **三端一一对口 `Worker` 与独立并发池**：在同一 `Executor` 抽象端口下提供 `agy app` → `AgyAppAdapter`、`agy cli` → `AgyCliAdapter`、`codex cli` → `CodexAppServerAdapter` 三个对口实现；各端维护独立并发池（开源默认每池 `8`，多核本机可设 `10 / 10 / 10`），互不阻塞，且均支持按 `Router` / `Worker` / `Reviewer` / `Watchdog` 角色绑定 `RoleModel`。
3. **跨托管多仓库隔离与 PR 交付**：同一工作区语义覆盖纯本地目录、GitHub（`gh`）与自建 Gitea（`tea` CLI，未登录时回退 Gitea HTTP 接口）仓库，提供 `live_read` / `exclusive_exec` / `write` 三态 `AccessMode` 租约及可选并发 `git worktree`。
4. **独立进程保活与无劫持观察**：`Coordinator` 与 `Watchdog` 由 macOS 用户级 `launchd` 常驻保活，`rex` 作为纯只读观察窗分屏展示工单态势与 `Worker` 输出流，彻底放弃易冲突的薄 PTY 热键与 `tmux`。

### 1.2 刻意不做项
- 不依赖 `@deepseek-ai/dsh`、`Cordis` 或 `tmux`。
- 不引入集中式云端状态库或跨账号共享远端锁。
- 不替人类默认开启远端仓库 Auto-Merge，不绕过目标仓库权限与审批检查。

---

## 2. 架构全景图

![Super Agent 多端多仓协调架构](assets/architecture.svg)

> 交互式版本（支持节点检索、缩放与动效切换）：[docs/assets/architecture.html](assets/architecture.html)。

---

## 3. Super-Agent 原生核心概念与模块映射

系统完整继承 `vendor/deepseek/core/`（`Intake`、`Evals`、`Tickets`、`Assignments`、`Replies` 五个内核部件与 `Ports`），将原有本地原型代码按职责深化为以下模块与接缝：

### 3.1 `Source` 与 `Channel`（本地三端入口 + 双代码托管）
- **`source:local`**：将 `agy cli`、`agy app` 与 `codex cli` 的用户输入、追问、控制指令及交互面板事件标准化为不可变 **Trigger**，经 `Thread` 序列投递给 `Coordinator`；写入侧通过 **Outbox** 在前台空闲窗口（2 秒合并去重）或即时阻断通道回投结果。
- **`Channel` 与双托管交付**：面向 GitHub（`gh`）与自建 Gitea（`tea` CLI，未登录时回退 Gitea HTTP 接口）代码仓提供统一分支与 PR 创建出口，并封装三态目录租约（`<repo>/.git/sa-lease.json`，非 Git 目录落本机状态目录）。首期聚焦本机三端主动派单与双平台 PR 交付；远端 Issue/PR `@agent` 通知轮询预留为二期可开关的 `Source` 插件。

### 3.2 `Router`（只读主会话 / `Assessor`）
- 面向当前工作目录的只读会话，负责 **Eval** 研判（确定性 `Gate` + 语义 `Assessment`）、产出 `Decision` 与不可变 `Mandate`、在事务中稳定拆单（分配 `T-01..T-nn` 及专属逻辑 `Thread`）、按依赖与写入范围决定并发开启的 **Worker** 数量，并通过 `Inline & Spill` 链式召回按引用分页读取 `Event → Thread → Ticket → Assignment → Report → Evidence`。
- 运行环境严格收口为只读权限，防止前台主会话直接改动业务文件。

### 3.3 `Coordinator`（`Engine` + `Domain` + `Store` + `Outbox`）
- 常驻守护进程（`launchd` 保活），将目前分散在 `src/domain.ts` 与 `src/store.ts` 的双状态维护收敛至单一原子事务边界：在一次 `node:sqlite` WAL `SAVEPOINT` 内同步 `Engine` 聚合、工作区视图、要求版本（`requirementsVersion`）、原生审批/提问表（`Attention`）与 `Outbox` 回投账本。
- 对外暴露角色感知 Streamable HTTP MCP（`Router` 工具集 / `Worker` 回调面 / `ui://super-agent/*` 面板与状态行视图）、旁路确定性 CLI（`super-agent status|pause|cancel|resume|approve`）以及供 `rex` 消费的只读 Unix Socket 事件流。
- 避让 macOS 系统工具 `/usr/sbin/sa`：主命令定为 `super-agent`，`sa` 作为优先于 `/usr/sbin` 的用户目录符号链接注册，并在启动检查中显式校验真实路径。
- **单守护进程直连拓扑与多端隔离规则**：
  - **单进程合一（`Coordinator` 内置 Streamable HTTP MCP）**：全机仅运行 1 个由 `launchd` 常驻保活的 `Coordinator` 进程，直接在环回地址 `http://127.0.0.1:<port>/mcp` 提供标准 Streamable HTTP MCP 服务（配合本机 Bearer Token 与环回来源校验）。`agy cli`、`agy app`（`mcp_config.json` 配置 `"url"`）与 `codex cli`（`config.toml` 配置 `url`）全部通过本地 HTTP URL 直连该同一进程，**无需为各终端或桌面客户端派生任何 `stdio` MCP 桥接子进程**，任一前端关闭均不影响其余端。
  - **角色分权、防串台三道锁与亚毫秒事务边界**：
    1) 发起与追问 `Trigger` 强制携带精确到客户端会话实例的 `ChannelRef`（`source: "local:<surface>", thread: "<clientSessionId>"`），`Outbox` 回报与 `Attention` 严格原路回投发起窗口（连同 `agy app` 内不同聊天窗口也不串台）；
    2) 默认列表与底栏状态视图按 `(surface, workspace)` 过滤，显式 `--all` 或 `rex` 全局观察面板才汇总全机三端队列；
    3) `/mcp/worker` 短期令牌硬绑定 `(ticketId, assignmentId, generation)`，且 `Store.atomic()`（`BEGIN IMMEDIATE`）内仅同步写入状态与 `sa_engine_effect` 后立即提交，严禁在事务块内执行任何耗时外部 I/O。开发自举或并行测试时，可通过 `SUPER_AGENT_HOME` 与独立监听端口启动物理隔离的新守护实例。
  - **AGY 桌面端与 CLI Worker 数据目录隔离**：桌面 `agy app` 原生会话位于 `~/.gemini/antigravity`，`agy cli` 后台 `Worker` 位于 `antigravity-cli` 数据目录，底层运行态各自独立不抢锁。

### 3.4 `Executor` 与三宿主对口 `Worker` 池
实现 `vendor/deepseek/core/ports.ts` 的 `Executor` 端口（`start` / `deliver` / `stop`），在单 `Coordinator` 内按不透明池键 `poolKey`（`agy-app` / `agy-cli` / `codex-cli`）独立核算并发上限（开源默认每池 `8`，多核本机可设为 `10 / 10 / 10`；某一池满载时仅 `continue` 跳过该池后续排队工单而不饿死另两端），同时统一施加全机 `maxExclusiveExec`（默认 `4`）重编译/单测护栏与同宿主 `429` 协同退避：

```ts
export interface HostWorkerAdapter {
  readonly adapter: "agy-app" | "agy-cli" | "codex-app-server" | "memory";
  startAssignment(ticket: Ticket, assignment: Assignment, roleModel: RoleModel): Promise<WorkerHandle>;
  deliverInput(handle: WorkerHandle, batch: Input[]): Promise<DeliveryAck>;
  requestStop(handle: WorkerHandle, reason: string): Promise<void>;
  confirmQuiescence(handle: WorkerHandle): Promise<QuiescenceState>;
}
```

- **`AgyAppAdapter`（对口 `agy app`）**：通过桌面端公开文档化的本地 `product.v1.ConversationService`（Connect HTTP+JSON：`CreateConversation`、`GetConversation`、`ListConversations`、`UpdateConversation`）在对应 Project 下创建带 `super-agent` 标签与分组的桌面端原生后台对话，配合 `Coordinator` HTTP MCP 回调汇报进展与结果，可在左侧栏直接查看与接管。
- **`AgyCliAdapter`（对口 `agy cli`）**：通过 `agy acp --stdio --app-data-dir antigravity-cli`（或 `stream-json`）在独立 CLI 数据目录运行隔离会话，注入只读/写入边界、禁用递归派单并支持终端 `agy --conversation <id>` 接管，不依赖桌面 GUI 在线。
- **`CodexAppServerAdapter`（对口 `codex cli`）**：对接单个受管私有 `codex app-server`（Unix Socket JSON-RPC，握手开启 `experimentalApi: true`），通过 `turn/start` 与 `turn/steer` 投递初始需求与运行中补充；枚举并逐项禁用继承的外部可写 MCP 后调用 `mcpServerStatus/list` 断言；按 `AccessMode` 强制装配 Seatbelt 沙箱（权限升级时停旧轮另起新 `Assignment` 与新线程）；支持终端 `codex resume <threadId>` 接管并注入 `SA_ASSIGNMENT_ID` 进程组标签。
- **`InMemoryExecutorAdapter`**：用于单进程内存 SQLite 回归测试验证分池与跨池锁不变量，不拉起外部模型进程。

### 3.5 `Watchdog`（独立只读巡检与异常诊断）
- 作为独立保活进程（或轻量常驻任务）只读读取健康快照与事件账本，结合单调时钟（`process.hrtime.bigint`）与系统时钟差值识别 macOS 合盖休眠窗口，唤醒后先给足宽限期；自动豁免等待人工回答（`Attention`）与限流退避中的工单（零模型 Token 消耗）。
- 仅当越过硬超时、连续同因失败或检测到残留孤儿进程时，按 `RoleModel.watchdog` 拉起只读诊断会话，向 `Coordinator` 提出带执行代次（`generation`）的恢复或对账建议。

---

## 4. 角色模型配置体系（`RoleModel`）

参考上游 `src/policy.ts`（`RoleModelSchema`）与 `src/app/role-models.ts`（`initializeRoleModel` 按角色独立装配且不污染全局默认选型），本项目定义三端一一对口的分池配置结构：

```ts
export interface RoleModel {
  provider?: string;
  model: string | null;            // null 表示继承对应宿主 CLI 默认模型
  reasoningEffort?: "low" | "medium" | "high" | "xhigh" | "max";
}

export interface SurfacePoolConfig {
  maxWorkers: number;              // 单池并发上限（开源默认 8，多核本机可设 10）
  adapter: "agy-app" | "agy-cli" | "codex-app-server";
  roles: {
    router: RoleModel;             // 只读主会话：Eval 研判、拆单与汇总
    worker: RoleModel;             // 常规工单执行：对口 Worker 池（支持按单覆盖）
    reviewer?: RoleModel;          // 可选只读角色：复杂根因分析与写单独立复核
    watchdog: RoleModel;           // 异常只读诊断：仅故障或停滞时唤醒
  };
}

export interface HostRoutingSettings {
  routing: "same-surface";         // 默认严格对口：app->app, cli->cli, codex->codex
  guardrails: {
    maxExclusiveExec: number;      // 全机重型编译/单测并行护栏（默认 4）
  };
  pools: Record<"agy-app" | "agy-cli" | "codex-cli", SurfacePoolConfig>;
}
```

- **三端一一对口路由（`same-surface`）**：在 `agy app` 派单严格进入 `pools["agy-app"]`（`AgyAppAdapter`）、`agy cli` 严格进入 `pools["agy-cli"]`（`AgyCliAdapter`）、`codex cli` 严格进入 `pools["codex-cli"]`（`CodexAppServerAdapter`），仅当单张 `Ticket` 显式指定跨池/跨宿主复核时才跨池调度。
- **开源继承默认与本机私有覆盖**：仓库默认模板将全部角色的 `model` 设为 `null`（自动继承用户本机 `agy` / `codex` 默认配置，不在公开代码中硬编码模型代号）；用户通过本机私有文件 `~/.config/super-agent/settings.json`（权限 `0600`）覆盖双宿主各角色模型。
- **不破坏既有授权**：与上游 `policyVersion()` 保持一致，调整任意角色的 `RoleModel`、默认宿主路由或并发上限，均不会使既有未完成工单的 `Mandate` 失效。
- **会话内子代理枚举与外部执行区别**：`agy` 聊天会话内部子代理工具按任务路由内部少数抽象档位；而 `Coordinator` 通过 `Executor` 外部进程调起 `Worker` / `Router` / `Watchdog` 时，直接透传本机 CLI 支持的完整模型标识符与推理强度。
- **宿主全局规则与技能协同边界**：`Executor` 拉起本地 `Worker` 时自动复用宿主用户级编码规范、安全守卫与验证技能（含 `work-eval` / `doc-maintenance` / `app-acceptance`），无需修改共享技能源；工单 `Mandate` 显式约定单次任务的 Git 交付终点（仅本地验证 / 推送分支建 PR 待审 / 显式授权自动合入，优先于日常单会话默认直合主干行为），且 `Router` 与 `Watchdog` 强制锁定在只读职责分支，不触发写计划文件或 Git 写操作。

---

## 5. 并发不变量、三态工作区锁与完工三条件

```
Worker 提交 ready Report ─▶ [1] 候选报告绑定当前 Assignment / Turn / Requirements Version
                             ├─ [2] Landing Gate 验证通过（构建 / 测试 / PR 或本地变更规范）
                             └─ [3] Executor.confirmQuiescence 确认进程组与写句柄清零
                                      │
                                      ▼
                        全部满足 ──▶ 原子释放 AccessMode 租约、释放活跃槽并推进下游 Ticket
```

- **活跃槽位与等待态解耦**：仅活跃执行中的 **Assignment** 占用对应入口池（默认 `8`，本机可设 `10 / 10 / 10`）的并发槽；处于等待人工补充、**Attention** 提问挂起且轮次已结束，或等待前置依赖 `waiting_dep` 的 **Ticket** 均释放运行槽，消除多挂起单锁死队列的问题；全机 `exclusive_exec` 编译/单测并行度受 `guardrails.maxExclusiveExec` 统一约束。
- **三态 `AccessMode` 与 Git Worktree 隔离**：
  - `live_read`：纯检索与只读预查，允许并发读取。
  - `exclusive_exec`：运行测试、类型检查或端到端验收，同目录互斥，避免并发读写脏树或端口冲突。
  - `write`：默认原目录单写锁（兼容非 Git 目录与未提交草稿）；当显式并发修改同一代码仓时自动分配独立 `git worktree`，产出变更经由语义分支提交并通过 `gh` / `tea` 发起 PR，或经串行落地门禁安全合入。
- **四步停止与中断确权**：人工发出 `pause` / `cancel` 后，先在事务内撤销继续授权（阻止后续 **Input** 投递）→ 向宿主发送中断并回收后台终端 → 按 `SA_ASSIGNMENT_ID` 终止残留进程组并复核写句柄清零 → 确认静默后才归还 `write` 锁与槽位，否则转入待核对状态保留现场与锁保护。

---

## 6. 架构溯源与上游致谢

本项目的领域模型、核心状态机与多角色理念直接借鉴并基于 DeepSeek Harness Team 开源的 [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT License，固定版本提交 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`）及其架构文章 *Exploring Super-agent Design*。`vendor/deepseek/core/` 完整保留上游 MIT 许可与版权声明。

| 维度 | 上游 `dsh-superagent-prototype` | 本项目架构设计 |
|---|---|---|
| **核心词汇与状态机 (`src/core`)** | `Source`、`Trigger`、`Thread`、`Eval`、`Mandate`、`Ticket`、`Assignment`、`Executor`、`Outbox` | 100% 沿用原生概念与 `vendor/deepseek/core` 纯状态机边界 |
| **持久化账本与事务** | 单仓 `node:sqlite` JSON 聚合与 `Outbox` | 保留 WAL + `SAVEPOINT`，补强三条件解锁、活跃槽分离与三态租约 |
| **控制入口与观察界面** | `@deepseek-ai/dsh` + `Cordis` + Web Panel + `tmux` | 去 DSH 化：本地三端（`agy cli`/`app`、`codex cli`）+ `launchd` + `rex` 只读分屏 |
| **执行器与 `RoleModel`** | 面向 `dsh-superagent-router` / `worker` 预设 | 按三端对口分池：`AgyAppAdapter`、`AgyCliAdapter` 与 `CodexAppServerAdapter` 各自配置 `RoleModel` |
| **仓库支持与交付通道** | 绑定单一 `github.com` 仓库与 `gh` CLI | `Source`/`Channel` + `.sa-lease.json` + 可选 `worktree`，覆盖本地目录、GitHub（`gh`）与 Gitea（`tea`） |

---

## 7. 分阶段实施路线（确认方案及角色模型后拆票启动）

- **Phase M1（`Coordinator` 与 `Watchdog` 底座）**：收敛 `Domain` + `Store` 事务账本、落地按 `poolKey` 分池配额、三条件完成判据、`AccessMode` 租约与全机 `exclusive_exec` 护栏，接入单调时钟 `Watchdog` 与 `launchd` 常驻框架，并通过 `InMemoryExecutorAdapter` 验证全量状态机与跨池锁不变量。
- **Phase M2（三宿主对口 `Executor` 适配器与 `RoleModel` 装配）**：实现 `AgyAppAdapter`、`AgyCliAdapter` 与 `CodexAppServerAdapter`，打通按角色注入 `RoleModel`、只读边界隔离、递归 MCP 禁用与 `SA_ASSIGNMENT_ID` 进程组 `Quiescence` 清理。
- **Phase M3（GitHub & Gitea 双托管 `Channel` 交付）**：落地 `<repo>/.git/sa-lease.json` 跨客户端目录锁、显式并发 `git worktree` 隔离以及 `gh` / `tea` 分支与 PR 自动创建闭环。
- **Phase M4（三端控制面与 `Rex` 观察集成）**：完成 `source:local` 与角色感知 MCP 服务端、`agy app` MCP App 看板 `ui://super-agent/panel.html`、`codex cli` 状态栏以及 `super-agent rex` 分屏观察器。
