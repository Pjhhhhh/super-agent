# Super Agent

面向 macOS 本机多终端入口（`agy cli`、`agy app`、`codex cli`）与多代码托管平台（GitHub 与自建 Gitea）的异步 AI 领班协调器。

![Super Agent 多端多仓协调架构](docs/assets/architecture.svg)

> 查看可交互版本：在浏览器打开 [docs/assets/architecture.html](docs/assets/architecture.html)。

---

## 核心能力

- **三端一致 `Source` 与 `Router` 交互**：`agy cli`、`agy app`（含 MCP App 交互视图）与 `codex cli` 共用统一 `source:local` 与角色感知 MCP 入口；只读 `Router` 会话负责 `Eval` 研判、稳定拆单、`Domain.read` 链式分页召回（`Inline & Spill`）与结果汇总。
- **`Coordinator` 单进程分池直连与零串台**：由 macOS `launchd` 保活唯一 `Coordinator` 守护进程并内置本机 Streamable HTTP MCP（三端 URL 直连同一进程，零额外 MCP 子进程）；按 `agy app`、`agy cli`、`codex cli` 划分独立并发池（默认每池 `8`，本机可配 `10 / 10 / 10`）与精确到会话的 `ChannelRef` 原路回投，兼顾三端不互饿、原路不串台与单库 `SAVEPOINT` 原子写锁及先静默后验收解锁。
- **三端一一对口 `Worker` 池与 `RoleModel`**：在同一 `Executor` 端口下提供 `AgyAppAdapter`（`ConversationService` 桌面原生后台对话）、`AgyCliAdapter`（`agy acp` CLI 后台会话）与 `CodexAppServerAdapter`（私有 `codex app-server`），默认严格本端对本端调度并支持按角色绑定 `RoleModel`。
- **双托管 `Channel` 与 `Rex` 只读观察**：通过 `live_read` / `exclusive_exec` / `write` 三态 `AccessMode` 及可选 `git worktree` 隔离并发，按远端自动路由 `gh`（GitHub）与 `tea`（Gitea）创建 PR 交付；`rex` 仅作只读多窗格实时观察器，不劫持终端快捷键。

---

## 致谢与上游参考（Acknowledgments & Attribution）

本项目的领域概念、核心状态机与事务账本设计直接借鉴并参考了 DeepSeek Harness Team 开源的 [**dsh-superagent-prototype**](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT License）及架构设计文章 *Exploring Super-agent Design*：

- **内核复用与许可**：`vendor/deepseek/core/` 衍生自上游 `dsh-superagent-prototype` 的 `src/core`（固定提交 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`），完整保留 MIT License 与版权声明，详见 [vendor/deepseek/LICENSE](vendor/deepseek/LICENSE) 与 [vendor/deepseek/README.md](vendor/deepseek/README.md)。
- **架构演进差异**：上游原型基于 `@deepseek-ai/dsh`、`Cordis` 与 `tmux` 服务单一 GitHub 仓库；本项目保留其核心术语（`Source`、`Trigger`、`Thread`、`Channel`、`Eval`、`Decision`、`Mandate`、`Ticket`、`Assignment`、`Executor`、`Router`、`Worker`、`Watchdog`、`Outbox`）与因果状态机内核，独立构建适配 macOS 三端输入、三端对口独立 `Worker` 池、GitHub / Gitea 双平台以及 `launchd` + `rex` 观测的宿主架构，详见 [架构溯源对比](docs/ARCHITECTURE.md#6-架构溯源与上游致谢)。

---

## 仓库结构

```text
super-agent/
├── AGENTS.md                # 工程规范与 Agent 技能约定索引
├── GLOSSARY.md              # Super-agent 统一领域术语真源
├── docs/
│   ├── ARCHITECTURE.md      # 系统架构设计说明书
│   ├── adr/                 # 关键架构决策记录 (ADR)
│   ├── agents/              # 本地 Markdown Issue Tracker、Triage 与领域规则配置
│   └── assets/              # 架构图 (SVG / 交互式 HTML)
├── src/
│   ├── store.ts             # node:sqlite WAL 事务仓储、Outbox 与保存点实现
│   └── domain.ts            # 本地工单编排与状态视图实现（待按方案演进）
└── vendor/
    └── deepseek/core/       # 源自 DeepSeek dsh-superagent-prototype (MIT) 的领域内核
```

---

## 环境前置

- **Node.js**：`>= 24.0.0`（原生使用内置 `node:sqlite`）
- **本机执行宿主**：`codex`（支持 `app-server`）与 / 或 `agy`（支持 `acp`）
- **代码托管 CLI**：`gh`（GitHub）与 / 或 `tea`（自建 Gitea）
- **可选观察终端**：`rex`（只读分屏查看 `Coordinator` 工单态势与 `Worker` 输出）

---

## 文档导航

- [系统架构设计说明书](docs/ARCHITECTURE.md)
- [领域词汇表 GLOSSARY](GLOSSARY.md)
- [架构决策记录 (ADR)](docs/adr/)
- [开源许可协议 MIT LICENSE](LICENSE)
