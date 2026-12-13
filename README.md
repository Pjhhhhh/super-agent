# Super Agent

面向 macOS 本机多终端入口（`agy cli`、`agy app`、`codex cli`）与多代码托管平台（GitHub、Gitea 与纯本地目录）的异步多代理协调器。

![Super Agent 多端多仓协调架构](docs/assets/architecture.svg)

> 交互式架构图：[docs/assets/architecture.html](docs/assets/architecture.html)。

---

## 核心能力

- **前台派单与回执**　`agy cli`、`agy app` 与 `codex cli` 默认直通（`passthrough`）。显式启用自动路由后，`sa_submit` 返回受理编号与状态，启动在后台进行。Hook 提示主会话交还控制。AGY 可通过 `await-outbox` 监听，Codex 可在下次发话时取回结果。`inbox` 支持主动回投与受控 Codex 前台。
- **事件与订阅**　`sa_submit.threads` 和 `sa_subscribe` 绑定 Thread。订阅命中后按工单状态处理，不自动恢复已暂停的写入。外部评论轮询需要显式启用，限制目录和作者。无人值守预查只读，默认关闭。
- **紧凑 `Inline & Spill` 与 14 天热点归档折叠**：控制面与 Worker 回调工具均返回省略 `instructions` 原文的 `TicketSummaryView` 紧凑载荷，全文与证据按需走 `sa_read` 分页展开。超过 `archiveRetentionDays`（默认 14 天）的终态工单自动从默认列表折叠，活跃工单恒可见，`status --include-archived` 与 `sa_read` 仍可直接读取。
- **单守护进程分池、非阻塞 `Watchdog` 与会话分账**：macOS `launchd` 保活唯一 `Coordinator` 进程；`agy-app`、`agy-cli`（90s Warm Keep-Alive）与 `codex-cli` 维护独立并发池（默认 8，可配 10/10/10）；`Watchdog` 通过并发 `probeQuiescenceOnce` 与异步 `kern.waketime` 巡检；看板与 `status` 按 `computeEffectiveTokens` 分账统计有效非缓存 Token。
- **工作区与交付**　支持 `live_read`、`exclusive_exec`、`write` 与独立 `git worktree`。交付默认 `local_only`。只有明确授权的写单可在验收通过后经 `gh` 或 `tea` 交付。远端结果不明时保留现场供核对。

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
│   ├── hooks-config.ts      # 双宿主 hooks.json 幂等安装与卸载
│   ├── http-mcp.ts          # Coordinator HTTP MCP、/router/heartbeat 与紧凑载荷
│   ├── outbox-relay.ts      # 统一 Outbox 中继：SSE、同批合并、Heartbeat 去重与桌面通知
│   ├── panel.ts             # Swarm 风格 MCP App 交互看板（含有效非缓存 Token 统计）
│   ├── rex-observer.ts      # super-agent rex 只读分屏观察器与接管命令生成
│   ├── settings.ts          # HostRoutingSettings 解析（含归档天数与外部源配置）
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
- **隔离校验**　在独立 worktree 运行 `npm run verify:isolated`，依次执行 `npm run typecheck` 与 `npm run verify`。测试范围和来源配置兼容性见[本机可靠性验收记录](docs/LOCAL-ACCEPTANCE.md)。

---

## 本机前台与恢复

`super-agent status --all` 可查工单、接入端、当前会话与 `foregroundRevision`。下列命令用于独立测试实例，`$SA_HOME`、`$WS`、`$SESSION` 分别指实例目录、项目实际目录和目标前台的会话编号。

```sh
super-agent inbox --home "$SA_HOME" --workspace "$WS" --surface codex-cli --session "$SESSION"
super-agent watchdog --observe --once --home "$SA_HOME" --ticket T-01
```

1. **收取回执**　`inbox` 监听本机 SSE，空闲时向终端输出，`--once` 收取一批后退出。只有已经持有专用只读 Codex 前台的调用方，才可用 `--codex-socket` 指向当前用户的前台 Unix socket，并把 `--session` 设为该线程编号。它会请求原生回报轮，可能调用前台配置的模型。默认不连接任何宿主 socket，也不接管独立 TUI。离线测试仅使用模拟模型。
2. **换窗与控制**　在同目录、同入口的目标窗口输入 `/sa takeover T-01 0`，最后一项须等于工单当前前台版本。或使用 `super-agent takeover T-01 --revision 0` 并带上上例中的实例、入口、目录和会话参数。转交后控制、追问、审批与订阅需使用新会话和新版本。启用路由时，明确的 `暂停 T-01`、`取消 T-01` 可经 Hook 直达。已接管的工单追加版本，如 `暂停 T-01 v1`。审批必须明确 `--allow` 或 `--deny`，普通问题用 `--reply`。
3. **只读巡检**　`watchdog --observe` 独立读取健康响应与账本，可用 `--ticket` 定位一单。不加 `--once` 时持续观察。普通 `watchdog --once` 在线时由 Coordinator 对账，离线时只读，不改运行状态。
4. **明确授权的试修**　对有可信验收命令、干净 Git 基线及有效只读预查报告的项目，`super-agent trial T-01 --report "$REPORT" --text "$SCOPE" --allow --revision 0` 加上实例、目录、入口和会话参数，申请独立工作树中的本地试修。验收检查实际改动和命令结果。未授权时不启动，试修不推送。
5. **长期决定与协作**　已绑定的前台可按用户要求用 `sa_memory` 记录、更正、撤回、查询决定和历史。来源必须可见。本机实例之间用 `exchange` 双向确认后交换报告引用。参数与边界见[架构说明](docs/ARCHITECTURE.md)。

## 文档导航

- [系统架构设计说明书](docs/ARCHITECTURE.md)
- [源头设计对照笔记：Super-agent 设计探索](docs/references/super-agent-design-exploration.md)
- [领域词汇表 GLOSSARY](GLOSSARY.md)
- [架构决策记录 (ADR)](docs/adr/)
- [开源许可协议 MIT LICENSE](LICENSE)
