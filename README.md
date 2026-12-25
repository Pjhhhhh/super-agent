# Super Agent

在 macOS 上协调 Antigravity（App / CLI）与 Codex CLI 的后台多代理调度服务。开启后，前台窗口保持流畅对话，耗时改码、多步调研与测试在后台隔离工作树中并行运行，自动校验提交、创建 GitHub / Gitea PR 并将结果回投前台。

![Super Agent 多端后台协调架构](docs/assets/architecture.svg)

> 网页版架构图：[docs/assets/architecture.html](docs/assets/architecture.html)

## 核心特性

- **多端接入，前台不阻塞**：支持 `agy app`、`agy cli` 与 `codex cli`。默认保持原生直通；开启自动路由后，日常问答直接回复，复杂开发与调研转入对应后台执行池并行运行，完成后在空闲时回投结果。
- **并发工作树隔离与自动交付**：多个任务同时修改同一仓库时自动分配独立 `git worktree`，校验干净提交后按仓库远端自动通过 `gh`（GitHub）、`tea`（Gitea）创建 PR 或本地合入。
- **随时接管与跨端迁移**：支持在不同窗口接管在途任务，或在 Antigravity 与 Codex 执行池之间安全迁移进度；任务需要权限审批或业务确认时即时推送前台等待答复。
- **异常自愈与资源护栏**：常驻服务感知系统休眠、进程卡顿与环境错误，发现异常空转时自动安全暂停并保留现场，支持按角色配置模型与可选 Token 预算上限。

## 快速开始

### 环境要求

- macOS，Node.js `>= 24.0.0`
- 已安装并登录 `codex` 与/或 `agy` CLI
- 如需自动创建 PR：安装并登录 `gh`（GitHub）或 `tea`（Gitea）
- 可选：安装 `rex` 查看实时分屏观察面板

### 安装与启用

```sh
npm install
npm link
super-agent install-launchd
super-agent install-hooks
super-agent doctor
```

### 日常命令

```sh
super-agent on                  # 开启自动路由（复杂任务转入后台）
super-agent off                 # 切回原生直通（不影响在途任务）
super-agent agy                 # 启动带实时回执的 AGY CLI 交互窗口
super-agent codex               # 启动带实时回执的 Codex CLI 交互窗口
super-agent status --all        # 查看全部工单与执行池状态
super-agent takeover <工单或会话> # 本机接管隔离会话（跨窗口/跨端迁移需传 --surface/--session/--revision）
super-agent rex                 # 打开只读分屏观察窗
```

运行 `super-agent --help` 查看全部子命令与参数。

## 开发与验证

```sh
npm run hooks:install           # 启用仓库校验钩子
npm run check && npm run verify # 运行类型检查、静态护栏与测试
npm run verify:isolated         # 在隔离环境执行全量回归
```

测试覆盖范围与当前限制见[本机可靠性验收记录](docs/LOCAL-ACCEPTANCE.md)。

## 文档导航

| 想了解什么 | 入口 |
| --- | --- |
| 完整系统架构、模块职责与接口契约 | [架构设计说明书](docs/ARCHITECTURE.md) |
| 任务派发策略与权限规格 | [Assignment 与 Policy 规格](docs/ASSIGNMENT-POLICY.md) |
| 核心不变量与安全边界 | [核心不变量与边界](docs/INVARIANTS-AND-BOUNDARIES.md) |
| 实现状态与本机可靠性验收 | [实现与验收状态](docs/IMPLEMENTATION-STATUS.md) · [本机可靠性验收记录](docs/LOCAL-ACCEPTANCE.md) |
| 领域术语与长期架构决策 | [领域词汇表](GLOSSARY.md) · [架构决策记录](docs/adr/) |

## 致谢与许可

领域模型与核心状态机衍生自 DeepSeek Harness Team 开源的 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT，保留于 [vendor/deepseek/](vendor/deepseek/README.md)；设计对照见[源头设计对照笔记](docs/references/super-agent-design-exploration.md)）。

本项目自有代码采用 [MIT License](LICENSE)。
