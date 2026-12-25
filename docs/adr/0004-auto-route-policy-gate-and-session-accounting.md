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

## 架构演进（生态隔离常驻轻量 `Router` 与三端分接，已落地）

依据 2026-12-21 至 2026-12-22 宿主实测与用户确认，本 ADR 上文中「将用户前台会话直接挂载为只读 `Router`」及离线逐条派生评估工单的设计已被常驻轻量 `Router`（`src/resident-router.ts`）取代：

- **保留不变**：`Policy` 版本化 `Auto-Route Gate`（默认 `passthrough`、按接入端覆盖 `inherit | auto-route | passthrough`、切换不撤销既有 `Mandate`）、`/direct` 单回合免检租约、`TicketSummaryView` 紧凑载荷与 `Router`/`Worker` 物理不重叠两分账原则。
- **生态隔离双槽位常驻轻量 `Router`**：由 `Coordinator` 持久持有 `agy-cli`（默认 `gemini-helium-low`，承接 `agy-app` 与 `agy-cli`）与 `codex-cli`（默认 `gpt-6.2-sol` / `low`，承接 `codex-cli`）两个独立只读 `Router` 槽位，禁止跨生态混用，禁止空模型退回宿主默认重模型，仅暴露 `sa_*` 协调工具。严格区分三层概念：**用户输入**、**`Router` 会话回合**与**底层模型推理调用**——前台重模型恒为 **0 调用**；需语义判断的输入触发 1 个常驻轻量 `Router` 回合。
- **三级模型与推理档位证明链**：严格区分**要求模型**、**宿主配置确认模型**与**实际推理验证模型**（`runtimeModelConfirmed === true` 仅在真实 `agy_transcript` 存在 `PLANNER_RESPONSE` 或 `codex_rollout` 存在 `turn_context` 且时间戳匹配当前代次/回合时成立；仅配置回读显示 `配置已确认(缺推理记录)`）。无证据或模型/档位不符一律阻断。
- **五类输入分流、Fast Path 直通与忙时合批调度**（对齐原稿 §3.2 与 `vendor/deepseek/core/intake.ts`）：
  1. **普通聊天/问答**：轻量 `Router` 单回合直接回答，不建工单（前台 0 调用）。
  2. **新任务交办**：轻量 `Router` 单回合判断并分派工单，返回简短确认（前台 0 调用）。
  3. **已明确归属且授权有效的后续输入/答复/明确控制**：**程序 Fast Path 直达原 `Worker` 或状态机（前台与 `Router` 模型均 0 调用）**。
  4. **多任务协调或指代不清**：轻量 `Router` 单回合内调协调工具核实执行或向用户澄清（前台 0 调用）。
  5. **`Worker` 完成/提问与忙时积压批处理**：同生态槽位串行运行；**仅同一 `(surface, clientSessionId, workspace)` `turnEnvelope`（或同一受控外部来源范围）的积压请求可合批处理**，不同窗口按各自上下文分回合依次处理。
- **三端分接与软超时/软轮转参数**：
  - **AGY App**：`PreInvocation` 转发至 `agy-cli` 常驻 `Router` 并 `terminate`；空闲原窗主动回投经 `/router/push-claim` 发送 `[后台回执] 同步结果` 并由会话级一次性凭证校验替换渲染，避免展示随机 hex nonce。
  - **AGY CLI**：`PreInvocation` 转发并 `terminate`；`super-agent agy` 薄包装器支持空闲原终端主动回投。
  - **Codex CLI**：`UserPromptSubmit` `decision: "block"` 转发至 `codex-cli` 常驻 `Router`；`super-agent codex` 支持空闲原终端主动回投。
  - **当前默认运行参数**：宿主 Hook 超时 `30s`；脚本请求超时 `23.5s`（`HOOK_ROUTER_TURN_TIMEOUT_MS`）；`Router` 软超时 `13.5s`（预留 `>=10s` 安全裕量，请求超时禁止 Fail-Open 双重执行）；软轮转阈值 `35` 轮或累计缓存 `1,000,000` Token（新会话自动恢复最近 5 轮滚动摘要与活跃 `DecisionMemory`）；停机排空期对已生效控制操作记录 `reconciled_after_restart`。
- **防踩坑硬约束**：
  1. **Hook 软超时快返防 Fail-Open 双重执行**：软超时后先返回异步受理回执并照常 `terminate`/`block` 拦住前台重模型，后续结果经 `Outbox` 回投。
  2. **单轮请求信封锁死窗口身份（`turnEnvelope`）**：控制面工具从当前活跃信封强制继承 `(surface, clientSessionId, workspace)`，严禁模型手填。
  3. **富媒体与特殊上下文分流**：纯文本经 Hook 转发；含粘贴截图/二进制附件引导走 `/direct` 单回合直通。
  4. **分账与计量口径**：AGY 非重叠口径下 `inputTokens = rawInput + cachedInputTokens`、`totalTokens = inputTokens + outputTokens`；`routerSelfTokenUsage` 仅统计常驻 `Router` 自身 Token。

