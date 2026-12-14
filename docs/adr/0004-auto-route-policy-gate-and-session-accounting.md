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
