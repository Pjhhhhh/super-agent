# 0004. 本地三端自动路由门控（`Auto-Route Gate`）、同轮等待回传与会话级分账

为了在不破坏后台异步并发模型与纯原生零干扰体验的前提下，实现“打开即默认自动调用、关闭即退回宿主原生直通”，并在看板精确统计会话级 Token 消耗，我们决定在 `Policy` 下增设本地**自动路由门控（`Auto-Route Gate`）**、事件唤醒式短阻塞 `sa_wait` 工具以及 `Router` / `Worker` 物理不重叠两分账统计模型：

- **Considered Options**:
  1. 始终依赖大模型在系统提示词下自觉调用 `sa_submit`（消融实测表明主会话常误判为“小改动”而直接写文件，引发与后台 `Worker` 争锁与漏调）。
  2. 仅通过启停 `Coordinator` 守护进程开关功能（会连带中断已获 `Mandate` 的后台在途 `Ticket`，且 CLI / 无面板终端操作不便）。
  3. **`Policy` 自动路由门控 + 双宿主轻量 Hook 守卫 + `sa_wait` 有界事件唤醒 + 会话级两分账统计（选中）**：
     - 开关状态权威持久化于 `Coordinator` 账本并原子镜像至 `$SUPER_AGENT_HOME/auto-route-policy.json`（默认 `passthrough` 原生直通；支持默认策略与三端 `agy-app` / `agy-cli` / `codex-cli` 独立覆盖 `inherit | auto-route | passthrough`），变更不撤销既有 `Mandate`。
     - 安装于 `~/.gemini/config/hooks.json` 与 `~/.codex/hooks.json` 的只读原生 ESM 入口 `bin/auto-route-hook.mjs` 在 `passthrough` 态或守护离线时 Fail-Open 零注入、零拦截直通原生；在 `auto-route` 态下识别四层豁免放行后台 `Worker` 后，将前台会话挂载为只读 `Router`，首轮内联活跃 `Ticket` / `pending` `Attention` 并由精确 `matcher` 的 `PreToolUse` 守卫写操作。
     - `/mcp` 桥接 `bin/router-mcp-bridge.mjs` 采用多路复用无固定伪造 `bridge-<pid>` 握手与并发飞行表（支持 `notifications/cancelled`），使前台主会话可在 `sa_wait`（默认 `25s`、上限 `50s`）有界事件唤醒等待期间随时并行响应面板审批/控制动作。
     - 通过增量字节游标（AGY `transcript.jsonl`）与逆向尾部扫描（Codex `rollout.jsonl`，不访问私有 SQLite 库，严禁二次累加 `cached_input_tokens`）采集 `Router` 自启以来的净增协调 Token，与并发池 `Worker` 执行 Token 分账汇总（`totalTokenUsage = routerSelfTokenUsage + workerPoolTokenUsage`），杜绝重复计费与 OFF 态历史原生用量污染。
- **Consequences**: 同一台机器可在面板顶部、`super-agent on|off` CLI 与 `/sa on|off` 秒级切换三端自动路由；未开启时纯原生零打扰，开启时实质工作自动经 `Router` 拆单并发执行并在同轮直接回传结果或穿透 `Attention`。
