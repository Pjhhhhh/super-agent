# 0004. 本地三端自动路由门控（`Auto-Route Gate`）、同轮等待回传与会话级分账

为了在不破坏后台异步并发模型与纯原生零干扰体验的前提下，实现“打开即默认自动调用、关闭即退回宿主原生直通”，并在看板精确统计会话级 Token 消耗，我们决定在 `Policy` 下增设本地**自动路由门控（`Auto-Route Gate`）**、事件唤醒式短阻塞 `sa_wait` 工具以及 `Router` / `Worker` 物理不重叠两分账统计模型：

- **Considered Options**:
  1. 始终依赖大模型在系统提示词下自觉调用 `sa_submit`（消融实测表明主会话常误判为“小改动”而直接写文件，引发与后台 `Worker` 争锁与漏调）。
  2. 仅通过启停 `Coordinator` 守护进程开关功能（会连带中断已获 `Mandate` 的后台在途 `Ticket`，且 CLI / 无面板终端操作不便）。
  3. **`Policy` 自动路由门控 + 双宿主轻量 Hook 守卫 + `sa_wait` 有界事件唤醒 + 会话级两分账统计（选中）**：
     - **策略与单回合免检**：开关状态持久化于 `Coordinator` 账本并原子镜像至 `$SUPER_AGENT_HOME/auto-route-policy.json`（默认 `passthrough`，支持 `/sa on|off` 与 `super-agent on|off` 切换为 `auto-route` 或 `passthrough`，守护离线自动 Fail-Open 放行，三端支持独立覆盖 `inherit | auto-route | passthrough`），变更不撤销既有 `Mandate`。针对单回合简单本地操作，`/direct <任务>` 签发 `$SUPER_AGENT_HOME/direct-turns/<sha256>.json`（`0600` 权限、5 分钟 TTL）免检租约：不修改全局 `Policy`，仅放行当前回合 `PreToolUse`，在 `Stop` 或下轮非 `/direct` 用户发话时自动撤销；Codex Seatbelt 明确禁止受沙箱 Worker 写入 `direct-turns` 目录。
     - **双宿主 Hook 守卫与响应式唤醒**：安装于 `~/.gemini/config/hooks.json` 与 `~/.codex/hooks.json` 的 `bin/auto-route-hook.mjs` 在 `passthrough` 态或守护离线时零注入直通原生。`auto-route` 态下识别四层豁免放行后台 `Worker` 后，将前台会话挂载为只读 `Router`，首轮注入本会话与同目录历史窗口（`Session Rollover`）活跃工单和待审批 `Attention`。`PreToolUse` 守卫写操作与 `schedule` 轮询；`PostToolUse` 在 `sa_submit` 成功后强制主会话停轮交还（AGY 端启动单次后台 `super-agent await-outbox` 只读订阅 `events.sock`，Codex 端直接结束本轮），同时由 `OutboxRelay` 在派单、完工与 `Attention` 时触发非阻塞 macOS 桌面提示。
     - **全双工桥接与紧凑载荷**：`/mcp` 桥接 `bin/router-mcp-bridge.mjs` 采用多路复用并发飞行表（支持 `notifications/cancelled`），并在 `initialize` 透传 `x-super-agent-workspace` 自动继承执行目录。`sa_submit` 默认立即返回，由 `OutboxRelay` 在 `/router/heartbeat`（用户下次发话 `status="active"` 时）顺风车回投最近 6 条 `pending Outbox`（超出 6 条按批次合并）且与 SSE 严格去重；仅在用户显式要求同步等待时调用 `sa_wait`（默认 `45s`、上限 `120s`）。控制面与 Worker 回调均使用 `TicketSummaryView` 紧凑载荷（省略 `instructions` 原文，详情走 `sa_read`）。
     - **会话级两分账与有效非缓存口径**：通过增量字节游标（AGY `transcript.jsonl`）与逆向尾部扫描（Codex `rollout.jsonl`，严禁二次累加 `cached_input_tokens`）采集 `Router` 净增协调 Token，与并发池 `Worker` 消耗严格分账汇总（`totalTokenUsage = routerSelfTokenUsage + workerPoolTokenUsage`），并通过 `computeEffectiveTokens` 单独核算净增有效非缓存 Token。
- **Consequences**: 同一台机器可在面板顶部、`super-agent on|off` CLI 与 `/sa on|off` 秒级切换三端自动路由；未开启时纯原生零打扰，开启时实质工作自动经只读 `Router` 拆单并发执行并在异步回投或显式 `sa_wait` 时汇总交付。

## 架构演进（全局常驻轻量 `Router` 与三端分接，L1 待实施）

依据 2026-12-21 宿主能力实测与用户确认，本 ADR 上文中「将用户前台会话直接挂载为只读 `Router`」及离线时逐条派生评估工单的部分将在 L1 阶段被取代：

- **保留不变**：`Policy` 版本化 `Auto-Route Gate`（默认 `passthrough`、按接入端覆盖 `inherit | auto-route | passthrough`、切换不撤销既有 `Mandate`）、`/direct` 单回合免检租约、`TicketSummaryView` 紧凑载荷与 `Router`/`Worker` 物理不重叠两分账原则。
- **全局单常驻轻量 `Router`**：由 `Coordinator` 持久持有单个只读 `Router` 会话（默认运行在主用体系 `agy-cli` / `agy acp` 上，`roles.router` 必须显式指定轻量模型如 `flash` / `Gemini 4 Hydrogen`，禁止传 `null` 退回宿主默认重模型，仅暴露 `sa_*` 协调工具，无文件改写与任意命令执行权限），充当跨入口唯一序点、协调点与短期上下文。严格区分三层概念：**用户输入**、**`Router` 会话回合**与**底层模型推理调用**——前台重模型恒为 **0 调用**；需语义判断的输入触发 1 个常驻轻量 `Router` 回合（单回合内允许调用 `sa_status`、`sa_control`、`sa_submit` 等协调工具并读取工具结果后组织最终答复，按常驻 `Router` 实际底层推理 Token 如实记账）。仅当用户显式将常驻 `Router` 宿主配置为 `codex-cli` 时，才由 `codex app-server` 承载，保证与 Codex 配额物理隔离。
- **五类输入分流、Fast Path 直通与忙时合批调度**（对齐原稿 §3.2 与 `vendor/deepseek/core/intake.ts`）：
  1. **普通聊天/问答**：轻量 `Router` 单回合直接回答，不建工单（前台 0 调用）。
  2. **新任务交办**：轻量 `Router` 单回合判断并分派工单，返回简短确认（前台 0 调用）。
  3. **已明确归属且授权有效的后续输入/答复/明确控制**（显式目标、唯一待答 `Attention` 答复、已订阅 `Thread` 命中 `Intake` `owners`）：**程序 Fast Path 直达原 `Worker` 或状态机（前台模型 0 调用、常驻 `Router` 模型 0 调用）**。
  4. **多任务协调或指代不清**：轻量 `Router` 单回合内调协调工具核实执行或向用户澄清（前台 0 调用）。
  5. **`Worker` 完成/提问与忙时积压批处理**：常驻 `Router` 串行运行（并发度 1）；空闲时逐条即时处理。**仅身份与权限范围一致（同一 `(surface, clientSessionId, workspace)` `turnEnvelope`，或同一受控外部来源范围）的积压事件/回报才合并进同一 `Router` 回合直接执行控制操作；不同窗口或不同工作区的请求按各自 `turnEnvelope` 分回合依次处理**，不跨身份混批，复用现有窗口归属校验。
- **三端分接机制**（基于 2026-12-21 本机隔离实测）：
  - **AGY App（主用入口）**：`PreInvocation`（`invocationNum === 0`）拦截用户原话转发至常驻 `Router`，以 `terminationBehavior: "terminate"` 结束前台轮次（前台模型 0 调用），并通过 `systemMessage.metadata.user_markdown` 内联渲染 `Router` 回复（`agy --hub` Web UI `2.42.0` 实测 `systemMessage: ""` 与非空均原生渲染为 `Agent said` Markdown，支持加粗与行内代码，无错误样式与折叠框；`systemMessage: ""` 不向模型注入内容）。配合官方 MCP App 侧栏（`aux_pane`：`ui://super-agent/panel.html`）实时展示工单与审批及 macOS 桌面提示；空闲回窗基础闭环为“原窗口下次发话 `PreInvocation` 自动补收 `user_markdown` 内联展示（实时侧栏与桌面提示作为增强）”（产品等级：`基础可用`），L1 同步实测 `aux_pane` 经 `app.sendMessage()`（`ui/message`）在无手势条件下自动唤醒空闲对话的可行性与气泡样式以争取`完整可用`，不回退启动前台重模型。
  - **AGY CLI**：`PreInvocation`（`invocationNum === 0`）拦截转发至常驻 `Router` 并 `terminate`（CLI TUI `1.6.1` 实测不渲染 `user_markdown`，仅将 `errorMessage.userMessage` 渲染为 `⚠` 提示行，前台模型 0 调用；空闲靠桌面提示与下次发话补收，或配合 `super-agent rex` 观察）。
  - **Codex CLI**：默认配置（常驻 `Router` 在 `agy-cli`）下统一走已实测通过的 `UserPromptSubmit` `decision: "block"` 拦截转发至常驻 `Router`（前台模型 0 调用，防止 Codex 配额故障拖死 AGY App 主入口）；仅当用户显式将常驻 `Router` 宿主配置为 `codex-cli` 时，才启用 `sa codex`（`codex --remote unix://<sock> resume <routerThreadId>`）直连并支持空闲实时主动推送（已用本机模拟模型实测通过）。
- **防踩坑硬约束（L1 实施必须落实）**：
  1. **Hook 软超时快返防 Fail-Open 双重执行**：转发类 Hook（AGY `PreInvocation`、Codex `UserPromptSubmit`）宿主 `timeout` 调升至 `30s`；`Coordinator` 路由端点在 `Trigger` 落盘后执行软超时（默认 `8s`），窗口内完成则直接返回 `Router` 回复文本并终止前台轮次，超时未完则先返回“已交由 `Router` 后台处理”回执并照常 `terminate` / `block` 拦住前台重模型，严禁触发宿主 Fail-Open 导致双重派工与双倍计费，后续结果经 `Outbox` 回投。
  2. **单轮请求信封锁死窗口身份（`turnEnvelope`）**：`Coordinator` 每次向常驻 `Router` 投递窗口输入或受控外部来源候选批次时绑定不可伪造的请求信封，控制面工具从当前活跃信封强制继承 `(surface, clientSessionId, workspace)`，禁止由 `Router` 模型手填窗口标识或目录；仅同一 `turnEnvelope`（或同一受控外部来源范围）的积压请求可合批处理，不同窗口或工作区按各自上下文分回合依次处理，防止跨目录/跨窗口串单（保住 `C/10` 隔离不变量）。
  3. **富媒体与特殊上下文分流**：`PreInvocation` / `UserPromptSubmit` 仅承接纯文本输入；含粘贴截图、二进制附件或需当前窗口模型直接看图的操作引导走 `/direct` 单回合直通，不静默丢弃附件上下文。
- **分账口径收敛**：常驻 `Router` 落地后，`routerSelfTokenUsage` 仅统计 `Coordinator` 常驻 `Router` 会话自身 Token，前台 `passthrough` 与 `/direct` 回合不再混入协调账本。

