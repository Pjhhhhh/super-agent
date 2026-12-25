# Super Agent

遵循上游 `dsh-superagent-prototype`（MIT）核心概念的异步多代理协调领域，覆盖三端入口、工单状态机、隔离执行与双托管平台交付。

## Language

### 来源、评估与授权

**Source**:
持续产生外部事件的入口实现与实例配置，覆盖本机终端会话（`source:local`）与远端代码托管事件。
_Avoid_: Webhook 钩子、事件源

**Trigger**:
由某个 **Source** 产出的单条不可变原始事件，包含发起人身份与所在 **Thread** 引用，是审计与去重的基本单元。
_Avoid_: 消息事件、请求包

**Thread**:
归属同一上下文、按时间先后排列的 **Trigger** 序列，每次最多允许运行一个 **Eval**。
_Avoid_: 会话流、聊天窗口

**Channel**:
对应 **Thread** 的写入与回复通道，承接 **Router** 确认、中间提问、分支推送与合并请求等外部输出。
_Avoid_: 回调地址、输出端

**Policy**:
控制谁可发起工作、命中哪些评估规则以及启用何种接受模式的版本化规则集，修改策略版本不撤销既有 **Mandate**。在本地三端入口（`source:local`：`agy-app`、`agy-cli`、`codex-cli`）下，`Policy` 同时承载版本化的自动路由门控（`Auto-Route Gate`，含默认 `passthrough` 与按接入端 `inherit | auto-route | passthrough` 覆盖），仅决定前台宿主新发话是否默认进入只读 **Router** 发起 **Eval**（与暂停待处理评估的 `Policy.paused` 严格区分），切换门控不撤销既有 **Mandate**，也不阻塞显式 `sa_submit`。`/direct` 单回合免检仅签发临时回合租约，不改变 `Policy` 版本。
_Avoid_: 全局开关、权限表

**Eval**:
面向 **Thread** 上一批 **Trigger** 的两层判断过程，先经确定性 `Gate` 核查身份与来源资格，再由语义 `Assessment` 作出 **Decision**。
_Avoid_: 路由判断、预分类

**Decision**:
**Eval** 产出的裁决结果，取 `accept`、`stop`、`ignore` 或 `unavailable` 之一。
_Avoid_: 评估结论、路由结果

**Mandate**:
经 **Eval** 接单后授予某个 **Ticket** 的不可变授权凭证，记录授权强度、工作范围与当时生效的 **Policy** 版本。
_Avoid_: 执行令牌、权限票据

### 工单、订阅与调度

**Ticket**:
持有一份 **Mandate** 与关联 **Channel** 的可调度工作单元，拥有独立编号、依赖关系与全周期证据。支持父子工单层级（中文统一称“子工单”，权限单调收敛并随父暂停/取消级联，子工单全部完成后父工单自动重入验收；外部 MCP/CLI 兼容名 `sa_spawn_subtask` / `spawn-subtask`）。
_Avoid_: 任务、子任务、Job

**Subscription**:
**Ticket** 与某个 **Thread** 之间的订阅关联，通过扇出（`Fan-out`）将后续新消息送达对应工单的 **Executor**。
_Avoid_: 监听关系、主题绑定

**Input**:
投递至 **Ticket** 的待消费上下文单元，包括人工追问、策略变更通知与系统提示。
_Avoid_: 队列切片、消息包

**Assignment**:
将一个 **Ticket** 绑定到特定 **Executor** 实例执行的一轮具体分派。
_Avoid_: 作业轮次、Run

**Report**:
**Assignment** 向协调系统汇报的结构化状态结论，取 `progress`、`waiting`、`ready`、`blocked`、`failed` 或 `dropped`。
_Avoid_: 进度回执、结果包

**Attention**:
当 **Worker** 提出需要人类拍板的问题或原生安全审批请求时，挂载在 **Ticket** 上等待答复的阻塞项。
_Avoid_: 人工干预项、弹窗审批

**Outbox**:
按 **Channel** 排队并防抖合并或即时投递外部输出（`acknowledgement` / `reply` / `notice`）的待发账本，由 `OutboxRelay`、`DeliveryLedger` 与 `receipt-format` 统一负责 SSE 推流、同批合并、Heartbeat 顺风车去重、6 级投递证据校验、正文清洗与快捷操作指引及桌面提示；超过 6 条合并消息时保留 `outbox:pending` 与 `outbox:<id>` 供按需召回全文。
_Avoid_: 消息回执、回调队列

### 角色与工作区隔离

**Router**:
由 **Coordinator** 持久托管的只读常驻轻量协调会话（`ResidentRouter`），按生态隔离维护 `agy-cli`（默认 `gemini-helium-low`，承接 `agy-app` 与 `agy-cli`）与 `codex-cli`（默认 `gpt-6.2-sol` / `low`）独立槽位，仅暴露协调工具。仅在生效 **Policy** 为 `auto-route`（或显式调用协调入口）时承担 **Eval** 研判、拆单与自然语言协调；明确归属的答复与控制优先走程序 Fast Path（零模型调用）。达到软轮转阈值（默认 35 轮或累计缓存 100 万 Token）时自动轮转会话；其协调 Token 与后台 **Worker** 执行开销分账核算。
_Avoid_: 前台助手、ControlSurface

**Coordinator**:
负责维持状态机、事务账本、并发槽位与合并回投的常驻协调守护模块。
_Avoid_: OrchestratorLedger、总控网关

**Executor**:
遵循内核抽象端口（`start` / `deliver` / `stop` / `checkInputInHistory`）、具体拉起并管理后台运行实例的执行端口实现，当前由 `agy-cli` 与 `codex-cli` 双后台执行池（`ExecutionPoolKey`）承接全部后台执行与主动接管迁移。
_Avoid_: WorkerRuntime、执行驱动

**Worker**:
由 **Executor** 为单一 **Ticket** 分配并运行在受控 **Access Mode** 下的隔离执行会话（`Executor Session`）。
_Avoid_: 子代理容器、执行器

**Watchdog**:
独立运行的只读巡检角色，正常等待与休眠期间保持零模型开销，结合异步 `kern.waketime` 防误判并以有界并发 `probeQuiescenceOnce` 巡检，自动识别长任务 `checkpoint` 活跃、`parent_join` 豁免、健康多文件审计与 `host_unreachable`；仅对致命环境/PTY/沙箱错误与完全相同行号区间的死循环连读发起零模型安全自动暂停，对分段读大文件与高步数写单仅发软告警，对疑似偏离交由 L2 只读语义诊断（独立 `watchdogTokenUsage` 分账），仅在真实停滞或连续失败时发起有限安全恢复（`maxSafeRecoveries`）。
_Avoid_: HealthWatchdog、心跳定时器

**Access Mode**:
授予当前 **Assignment** 的目标目录访问级别，分为实时只读（`live_read`）、独占检查（`exclusive_exec`）与写入（`write`）。对于不绑定本地目录的无目录会话（`sa:no-workspace`），访问级别恒锁定为 `live_read`，仅由 `agy-cli` 执行池承接，不分配物理目录租约。
_Avoid_: 目录锁、读写标志

**Quiescence**:
某个 **Assignment** 及其派生进程组均已退出、写文件句柄已释放的静默状态，是归还并发槽与写入占用的前置条件。
_Avoid_: 进程结束、执行完成
