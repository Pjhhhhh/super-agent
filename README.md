# Super Agent

面向 macOS 本机多终端入口（`agy cli`、`agy app`、`codex cli`）与多代码托管平台（GitHub、Gitea 与纯本地目录）的异步多代理协调器。

![Super Agent 多端多仓协调架构](docs/assets/architecture.svg)

> 交互式架构图：[docs/assets/architecture.html](docs/assets/architecture.html)。

---

## 核心能力

- **全双工异步 `Router` 与默认 `Auto-Route Gate`**：`agy cli`、`agy app`（含 MCP App 面板）与 `codex cli` 共用统一 `source:local` 入口，默认开启 `auto-route`（`/sa off` 与 `super-agent off` 可切回原生直通，`/direct <任务>` 支持单回合临时直通免检，守护离线自动 Fail-Open）。`sa_submit` 自动继承 AGY/Codex 当前执行目录；`PostToolUse` 派单后强制立即停轮交还主会话，AGY 端经 `super-agent await-outbox` 订阅 `events.sock` 实现零 Token 响应式唤醒，Codex 端直接结束本轮等待 `/router/heartbeat` 顺风车回投 `pending Outbox`，并在 macOS 上触发派单/完工/Attention 非阻塞桌面提示；仅在显式要求同步等待时调用 `sa_wait`（上限 120s）。
- **事件驱动、`Thread` 订阅直通与外部源轮询**：`sa_submit(..., threads=[...])` 与 `sa_subscribe` 支持为工单绑定外部/话题 `Thread`（如 `github:owner/repo#42`、`topic:auth`）；后续通过 `POST /events`、`super-agent event` 或快捷指令 `/t <ticketId> <补充要求>` 投递同 `Thread` 事件时，Fast Path 直接推入在跑或唤醒对应 `Worker`（0 Router Token），未订阅事件才进 Slow Path 通知 `Router` 评估。`SourcePoller`（`src/source-poller.ts`、`POST /sources/poll`、`super-agent poll-sources [--once]`）支持按 `settings.json` 中的 `sources` 增量轮询 GitHub / Gitea 评论并自动建基线游标防历史洪峰。
- **紧凑 `Inline & Spill` 与 14 天热点视图归档折叠**：`sa_submit`、`sa_follow`、`sa_wait`、`sa_control`、`sa_resolve_attention`、`sa_status`、`sa_worker_progress` 与 `sa_worker_report` 均返回省略 `instructions` 全文的 `TicketSummaryView` 紧凑载荷，完整指令与证据通过 `sa_read` 分页展开；超过 `archiveRetentionDays`（默认 14 天）的终态工单自动从默认列表折叠（`status --include-archived` 与 `sa_read` / `get` 仍可直读，活跃工单永不折叠）。
- **单守护进程分池与非阻塞 `Watchdog`**：macOS `launchd` 保活唯一 `Coordinator` 进程，内置 Streamable HTTP MCP 并配套多路复用 `bin/router-mcp-bridge.mjs`（按 `mtimeMs` 缓存配置）；按 `agy-app`、`agy-cli`、`codex-cli` 划分独立并发池（默认每池 `8`，可配 `10 / 10 / 10`）与 `ChannelRef` 防串台回投；`Watchdog` 通过并发 `probeQuiescenceOnce` 与异步 `kern.waketime` 实现毫秒级无阻塞巡检。
- **三端对口 `Worker` 与双托管交付**：在同一 `Executor` 端口下提供 `AgyAppAdapter`、`AgyCliAdapter` 与 `CodexAppServerAdapter`；支持 `live_read` / `exclusive_exec` / `write` 三态租约、可选 `git worktree` 隔离、`gh`/`tea` PR 交付及 `super-agent rex` 只读分屏观察。

---

## 致谢与上游源头

本项目的领域模型、核心状态机与异步协调原则衍生自 DeepSeek Harness Team 开源的 [**dsh-superagent-prototype**](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT License）及设计文章《Super-agent 设计探索：迈向更自主的 Agent 系统》（逐章对照见 [源头设计对照笔记](docs/references/super-agent-design-exploration.md)）。

- **内核复用**：`vendor/deepseek/core/` 来自上游 `src/core`（提交 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`），保留 MIT License 与版权声明，详见 [vendor/deepseek/LICENSE](vendor/deepseek/LICENSE) 与 [vendor/deepseek/README.md](vendor/deepseek/README.md)。
- **架构演进**：上游原型绑定 `@deepseek-ai/dsh`、`Cordis`、`tmux` 与单一 GitHub 仓库；本项目保留其领域词汇与状态机内核，独立构建适配 macOS 三端输入、对口 `Worker` 池、双托管交付与 `launchd` + `rex` 观测的宿主层，详见 [架构溯源对比](docs/ARCHITECTURE.md#6-架构溯源与上游致谢)。

---

## 仓库结构

```text
super-agent/
├── AGENTS.md                # 硬边界与工程校验索引
├── GLOSSARY.md              # 领域术语唯一真源
├── bin/                     # super-agent CLI、auto-route-hook 与 router-mcp-bridge
├── docs/
│   ├── ARCHITECTURE.md      # 系统架构设计说明书
│   ├── adr/                 # 架构决策记录 (ADR 0001~0004)
│   ├── agents/              # 领域规则、Issue 跟踪与标签约定
│   ├── assets/              # 架构图 (architecture.svg / architecture.html)
│   └── references/          # 源头设计对照笔记
├── src/
│   ├── adapters/            # agy-app / agy-cli / codex-app-server、seatbelt 与转录采集
│   ├── cli.ts               # 主命令与 worker-progress/attention/report CLI
│   ├── domain.ts            # 工单编排、O(1) 批量投影、两阶段派单与有序门禁
│   ├── event-stream.ts      # events.sock 只读 JSONL 事件流与 0 订阅短路
│   ├── forge-channel.ts     # GitHub (gh) / Gitea (tea + REST) PR 交付通道
│   ├── http-mcp.ts          # Coordinator HTTP MCP、/router/heartbeat 与紧凑载荷
│   ├── outbox-relay.ts      # 统一 Outbox 中继：SSE、同批合并、Heartbeat 去重与桌面通知
│   ├── panel.ts             # Swarm 风格 MCP App 交互看板（含有效非缓存 Token 统计）
│   ├── source-poller.ts     # 外部源（GitHub / Gitea）评论增量轮询与基线游标
│   ├── store.ts             # node:sqlite WAL 事务仓储、Outbox 与保存点
│   ├── watchdog.ts          # 异步 kern.waketime、并发 probeQuiescenceOnce 与熔断
│   └── workspace-manager.ts # git worktree 隔离与 sa-lease.json 只读镜像
├── verification/            # 类型检查与端到端回归测试 (npm run verify)
└── vendor/
    └── deepseek/core/       # 源自 dsh-superagent-prototype (MIT) 的领域内核
```

---

## 环境前置与校验

- **Node.js**：`>= 24.0.0`（内置 `node:sqlite`）
- **本机宿主**：`codex`（支持 `app-server`）与 / 或 `agy`（支持 `acp`）
- **托管 CLI**：`gh`（GitHub）与 / 或 `tea`（Gitea）
- **可选观察终端**：`rex`
- **校验命令**：`npm run typecheck && npm run verify`

---

## 文档导航

- [系统架构设计说明书](docs/ARCHITECTURE.md)
- [源头设计对照笔记：Super-agent 设计探索](docs/references/super-agent-design-exploration.md)
- [领域词汇表 GLOSSARY](GLOSSARY.md)
- [架构决策记录 (ADR)](docs/adr/)
- [开源许可协议 MIT LICENSE](LICENSE)
