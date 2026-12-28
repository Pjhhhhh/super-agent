# 《Super-agent 设计探索：迈向更自主的 Agent 系统》源头对照笔记

- **源头文章**：《Super-agent 设计探索：迈向更自主的 Agent 系统》（*Exploring Super-agent Design*）
- **作者与团队**：DeepSeek Harness 团队（Yujia Qiao 等）
- **微信原文**：[本地原文（纯文本）](super-agent-design-original.txt) · [微信公众号图文版](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg)。文本保留图注和“图片”占位，查看图示请用图文版。
- **配套开源原型**：[`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT License）。本仓库 [`vendor/deepseek/core/`](../../vendor/deepseek/core/) 固定于 [`8c32a9dc`](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4)，对应的[设计文档](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/docs)、[源码](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/src)和[测试](https://github.com/deepseek-ai/dsh-superagent-prototype/tree/8c32a9dc5d72c033816c6a8110b37f40cf94fba4/tests)供实现时核对。
- **版权说明**：本文件为工程对照笔记与架构映射摘要，原文版权归 DeepSeek Harness 团队所有。

---

## 1. 为什么需要 Super-agent 与四大基础特征

- **核心痛点**：传统 Coding Agent 以单 `Session` 为基本单位且彼此隔离，用户并行推进多项工作时必须手动切换与维护上下文（实测人类通常仅能同时跟进 3~5 个活跃 `Session`），多任务上限受制于人的注意力；简单在单会话外接 CLI/MCP 仍受同步阻塞、上下文混杂与本地离线中断的限制。
- **四大基础特征**：
  1. **连续（Continuous）**：跨信道（如 IM、GitHub PR 评论等）保持连续上下文，用户始终面对同一个协作者而无需管理底层 `Session`。
  2. **高效（Efficient）**：多任务并行推进，无需等待上一条命令或任务完成即可接收下一条指令。
  3. **主动（Proactive）**：由环境 `Trigger` 驱动持续观察，该介入时主动推进，无需介入时保持安静。
  4. **持久（Persistent）**：始终在线、接入真实工作环境并在异常时自动恢复。
- **五大架构模块**：双层架构（第 2 节）、事件驱动（第 3 节）、面向人的交互（第 4 节）、计算/状态/环境分离（第 5 节）、Watchdog（第 6 节）。

---

## 2. 双层架构（Router 层 / Worker 层）

- **核心权衡**：单 `Session` 上下文连续但串行阻塞、吞吐低且多任务细节互扰；纯独立 `Session` 并发高但缺少全局记忆且多会话各自回复会造成交互混乱。因此将职责拆分为两层：
  - **2.1 Router 层**：常驻全局协调节点与序点（Sequence Point），承接人类交互与跨任务汇总；**不直接执行具体任务**（可不配备改写/执行工具），无需介入单任务内部拆解，使用较轻量的模型即可兼顾速度与效果；外部事件拥堵时天然通过 Prefill 并行形成批处理（Batching）。
  - **2.2 Worker 层**：彼此上下文隔离、挂载完整执行工具并配置最强模型；不直接对人类输出，而是向 `Router` 汇报，由 `Router` 统一对人回复并同步全局记忆；内部可再派生 Subagent 或 Agent Team，对 `Router` 透明。
- **本项目对照**：
  - 当前主入口为 **AGY App**，默认直通（`passthrough`）。启用 `auto-route` 后，[src/hooks/](../../src/hooks/)（`bin/auto-route-hook.mjs` 为薄入口）与 [hooks-config.ts](../../src/hooks-config.ts) 拦截纯文本发话转发至 `Coordinator` 托管的常驻轻量 [ResidentRouter](../../src/resident-router.ts)（`agy-cli` 槽位），支持 `/direct <任务>` 单轮直通与明确归属控制/答复（含按标题精确匹配）的零模型 Fast Path。
  - 后台 `Worker` 由 `agy-cli` 执行池（`AgyCliAdapter`，90s Warm Keep-Alive，进程组隔离与 ACP 护栏）承接；[subtasks.ts](../../src/subtasks.ts) 支持父子工单权限单调收敛、级联取消与子全完后自动重入父单验收。
  - [model-router.ts](../../src/model-router.ts)（冻结）与 [execution-admission.ts](../../src/execution-admission.ts) 负责四角色模型路由与持久化准入冷却。`codex-cli` 入口、模型证明结单强门禁与硬预算熔断已默认关闭（见文末[已关闭功能](#已关闭功能)表）。

---

## 3. 事件驱动（3.1 ~ 3.4）

- **3.1 事件过滤（Fast Path / Slow Path）**：环境事件（`Trigger`）具有“高噪音、低触发率”特征。先由确定性代码策略（Fast Path：来源、范围、白名单）筛除无关噪音，再将候选事件交由 LLM 语义策略（Slow Path）判断是否行动。
- **3.2 事件路由（订阅与直通）**：同一个话题或 PR 下的连续事件构成 `Thread`。`Router` 仅负责新任务冷启动与未订阅事件（Slow Path）；一旦创建 `Worker` 并建立对 `Thread` 的订阅，后续事件由程序直通已订阅 `Worker`（Fast Path），支持多对多订阅。
- **3.3 上下文组织（`Inline & Spill` 与链式召回）**：把有限上下文窗口当作 Cache 管理——近期高频关联信息（ID、前后相邻消息/摘要）直接 **Inline** 进上下文省去往返，超长或低频内容 **Spill** 到窗口外仅留引用，沿 `Trigger → Thread → Worker → Report` 引用图逐跳**链式召回（Chain of Recall）**。
- **3.4 提前行动（Speculative Execution）**：基于环境信号在后台静默复现与尝试修复，确认有价值才交付、否则保持安静，用后台算力换取人类注意力。
- **本项目对照**：
  - 核心主线沿用 `vendor/deepseek/core/` 的 `Intake`、`Evals` 与 `local:T-*` Fast Path；外部来源轮询、订阅工具与外部 `/events` 已默认关闭（`features.sourcePolling`）。
  - [http-mcp.ts](../../src/http-mcp.ts) 与 [domain.ts](../../src/domain.ts) 使用紧凑摘要（省略长 `instructions` 原文），完整内容通过 `Domain.read(ref, { offset, limit })`（`sa_read`）分页展开；超过 `archiveRetentionDays`（默认 14 天）的终态工单默认折叠。
  - 提前行动与静默试修未实现，L6 以后按需评估。

---

## 4. 面向人的交互（4.1 ~ 4.2）

- **4.1 全双工异步交互**：经典 ReAct Loop 调用同步工具会阻塞新输入；将耗时操作改为异步 `start()` / `stop()`，调用后立即返回“已启动”，后台完成后再以事件消息投递回会话，前台随时可继续接收用户新指令。
- **4.2 多信道带宽匹配**：IM 等即时信道侧重低打扰短结论（文中实证约束单次回复不超过 100 词）；GitHub/邮件/文档等异步信道侧重高信息密度的结构化交付（背景、改动说明与验证结果）。
- **本项目对照**：
  - `sa_submit` 立即返回受理状态。AGY App 空闲原窗经 `/router/push-claim` 零重模型主动渲染，或下次发话补收；[OutboxRelay](../../src/outbox-relay.ts) 与 [receipt-format.ts](../../src/receipt-format.ts) 按入口、会话和实际目录清洗并规范化 `\n\n` 分段防折叠后回投。
  - 交互面保留聊天窗口简明回执与冻结的 MCP App 看板；`agy-cli`/`codex-cli` 包装器、只读分屏观察器与远端 PR 交付均已默认关闭（见文末[已关闭功能](#已关闭功能)表）。

---

## 5. 计算、状态与环境的分离（5.1 ~ 5.2）

- **原文设计**：分两层解耦——1) 无状态云端 Agent Loop 计算容器与持久化数据库分离（突破单机休眠离线限制）；2) 云端计算与重状态本地执行环境分离，在端侧部署无状态轻量 daemon 暴露真实环境上下文（支持 BYOM，避免同步本地未提交改动与私有凭据）。
- **本项目对照**：本机阶段由 `launchd` 保活单进程 `Coordinator`，`node:sqlite` WAL 保存账本，执行端提供状态与静默证据。云端计算托管、跨机器账号及本机关机期间的远端值守后置。

---

## 6. Watchdog（外部 Control Loop）

- **原文设计**：分布式长跑系统不能仅靠进程存活探测，因为模型可能陷入无效循环或偏离目标；因此在主系统外引入独立的 `Watchdog` 控制回路，兼具基础设施故障恢复与模型语义进度诊断能力。
- **本项目对照**：当前核心主线仅保留 [watchdog.ts](../../src/watchdog.ts) 的确定性静默探测、休眠唤醒宽限期与重启对账。异常自动暂停（`features.watchdogAutoStop`）、L2 只读语义诊断（`features.watchdogSemantic`）与独立观察进程（`features.independentWatchdog`）均已默认关闭。

---

## 7. 初步实验数据与 Token 成本启示（7.1 ~ 7.2）

- **7.1 消融实验（300 条消息流、约 20 条工作请求，各重复 5 次）**：
  - **完成耗时**：Super-agent 为 **p50 = 12.4 分钟 / p95 = 15.7 分钟**，显著优于“单 Session + Subagent 工具”。中性提示下模型 5 次中有 0 次委派（全部自己做并不断被打断，p95 达 29.5 分钟）；提示优先委派后仍有 1 次误判任务“很小”自己执行形成长尾。双层架构通过系统级隔离消除了这种波动。
  - **Token 权衡**：维护多个独立会话会使双层架构的读缓存 Token 高于单 Session（以算力换取低延迟与高稳定性）；在 Super-agent 内部去掉直通机制后，Router 决策次数增加约 **30%**，总读缓存 Token 从 **2323 万**增至 **3177 万（+37%）**。
- **7.2 Router 批处理压力测试**：Trigger 到达率从每分钟 ~1 条升至 ~40 条时，平均 batch 从 **1.0 升至 2.8**，单次请求耗时仅从 **2.5s 增至 3.9s**，使单个决定分摊的推理时间从 **6.4s 降至 1.6s**。
- **对本项目的成本优化启示**：主会话若既深读待改源码、又高频率 `sa_wait` 轮询唤醒并叠加顶配模型，会把原本该由独立 `Worker` 隔离省下的长上下文重放费用加倍烧在 `Router` 侧。因此本项目落地了“默认异步不死等 + 禁止 `Router` 深度预读 + 紧凑返回体防落盘 + `RoleModel` 角色分级”。

---

## 8. 开放问题与本项目边界对照（8.1 ~ 8.4）

- **8.1 扩展双层架构与长程记忆**：保留单 Router 为基线；长期决策记忆已默认关闭（`features.decisionMemory`）。
- **8.2 脱离 Session 后的人机协作**：核心主线提供 MCP App 看板与 `Attention` 应用内审批卡；跨窗接管与分屏观察器已默认关闭（`features.crossSurfaceTakeover`、`features.rexObserver`）。
- **8.3 上下文边界与 A2A**：当前聚焦本机单实例协调；跨实例与跨机器 A2A 协作按边界后置。
- **8.4 安全与凭据隔离**：降低不可信输入下的提示词注入与凭据泄露风险。`AgyCliAdapter` 采用独立进程组与 ACP 兜底权限守卫（[workspace-guard.ts](../../src/workspace-guard.ts)），以 `0600` 文件传递短期 Worker 令牌并经 [admin-isolation.ts](../../src/hooks/admin-isolation.ts) 保护 `admin/` 与 `backups/`。外层宿主沙箱包裹已默认关闭（`features.seatbelt`）。

---

## 9. 总对照速查表

| 原文模块 | 原文核心思想 | 本项目当前主线 | 当前状态 |
|---|---|---|---|
| **2.1 Router 层** | 只读全局协调与拆单，不亲自动手干活，可用轻量模型 | `Auto-Route Gate` + `src/hooks/*` + `ResidentRouter`（`agy-cli` 槽位） + 短句/标题 Fast Path + `/direct` | 核心（当前层） |
| **2.2 Worker 层** | 上下文隔离、完整工具、高阶模型、不直连人类 | `agy-cli` 执行池 + `AssignmentSupervisor` + `ExecutionAdmission` | 核心（当前层） |
| **3.1~3.2 过滤与直通** | Fast Path 程序规则 + Slow Path 语义 + `Thread` 订阅直通 | 仅保留 `local:T-*` Fast Path；外部来源轮询与订阅已关闭 | 已关闭（`features.sourcePolling`） |
| **3.3 `Inline & Spill`** | 上下文当 Cache 管理：高频短摘要内联、长内容按引用链式召回 | 紧凑摘要 + `sa_read` 分页展开 + 14 天热点折叠 | 核心（当前层）；长期记忆已关闭（`features.decisionMemory`） |
| **3.4 提前行动** | 静默复现与试修，确认有效才交付 | 未纳入当前主线 | 未实现 |
| **4.1 全双工异步** | 受理和停止不阻塞前台，后台完成后回投 | 异步派单、独立停止、`/router/push-claim`、`receipt-format` 与冻结的 `DeliveryLedger` | 核心（当前层） |
| **4.2 多信道适配** | 按信道选择回复内容 | 聊天窗口简明回执 + 冻结的 MCP App 面板 | 核心（当前层）；远端 PR 与观察器已关闭（`features.forgeDelivery` / `features.rexObserver`） |
| **5. 存算与环境分离** | 无状态 Loop、数据库与端侧执行分离 | 本机单个 `Coordinator`、SQLite WAL、`deploy`（冻结）/`backup` 与执行句柄 | 核心（当前层） |
| **6. Watchdog** | 独立观察存活与进度，发现异常并纠偏 | `watchdog.ts` 确定性静默探测与重启对账 | 核心（当前层）；语义诊断与自动暂停已关闭 |
| **8.4 凭据隔离** | 模型通过受控能力执行任务 | 进程组隔离、ACP 兜底护栏、`admin-isolation` 与短期 `--token-file` | 核心（当前层）；外层宿主沙箱已关闭（`features.seatbelt`） |

### 已关闭功能

| 模块 | 开关 | 接回层 |
|---|---|---|
| `codex-app-server`、`codex-router-driver`、`codex-transcript`、`codex-result`、`codex-inbox` | `features.codexSurface` | L5 |
| `inbox`（CLI `agy` / `codex` 包装器） | `features.agyCliSurface` / `features.codexSurface` | L4 / L5 |
| 跨窗接管（`sa_takeover`、`/router/foreground`、`takeover`） | `features.crossSurfaceTakeover` | L4 / L5 |
| `seatbelt` | `features.seatbelt` | L4 / L5 |
| `watchdog-semantic`、`watchdog-anomaly`、`independent-watchdog` | `features.watchdogSemantic` / `watchdogAutoStop` / `independentWatchdog` | L6 以后 |
| `canary`、`report`、`report-metrics`、`decision-memory` | `features.canaryGate` / `ledgerReport` / `decisionMemory` | L6 以后 |
| `source-poller`、`local-source`、`forge-channel`、`forge-providers`、`forge-delivery-runner`、`rex-observer` | `features.sourcePolling` / `forgeDelivery` / `rexObserver` | L6 以后 |
| `model-proof`（三级模型证明结单强门禁）、硬预算熔断 | `features.modelProofGate` / `hardBudget` | L6 以后 |
