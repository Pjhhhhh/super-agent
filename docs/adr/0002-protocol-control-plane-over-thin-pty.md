# 0002. 以协议化 MCP 控制面、launchd 与 Rex 观察窗取代薄 PTY 与 tmux

薄 PTY 外壳通过拦截键盘热键（如 `Ctrl+]`）接管子终端窗口，容易破坏中文输入法组合框、终端快捷键与图形化 `agy app`，同时 macOS 本机也无需引入额外的 `tmux` 服务端。我们决定将 `Coordinator` 交由 macOS `launchd` 常驻保活（配合确定性巡检与轻量 `Watchdog` 探活），由 `Coordinator` 在本机环回端口提供 Streamable HTTP MCP（`http://127.0.0.1:<port>/mcp` 与 `/mcp/worker`）供三端 URL 直连，并为 stdio 宿主提供多路复用桥接 `bin/router-mcp-bridge.mjs`（按 `mtimeMs` 缓存 `daemon.json` 与 `auth.token`），同时提供状态视图（`ui://super-agent/*`）、`super-agent` 旁路子命令与短路径本地 Unix Socket 事件流完成 `Router` 与各入口交互，由 `super-agent rex` 驱动外部分屏器 `rex` 只读渲染工单态势与 `Worker` 输出流。

- **Considered Options**:
  1. 复用旧式薄 PTY 包装器 + `tmux` 分窗挂起后台作业（与图形端 `agy app` 不互通，且终端热键冲突频繁）。
  2. 协议化角色感知控制面 + `launchd` 保活 + `rex` 只读观察窗（选中）。
- **Consequences**: `agy cli`、`agy app` 与 `codex cli` 三端入口操作语义一致；关闭任意客户端窗口或 `rex` 观察窗格均不会中断后台运行中的 **Assignment**；空闲原窗主动回投统一通过宿主协议或受控薄包装器完成（AGY App 经 `/router/push-claim` 结合 `[后台回执] 同步结果` 一次性会话校验无 hex nonce 渲染），并按 `reconcileStartup` 恢复重启前遗留的 `launching`/`running` 工单。
