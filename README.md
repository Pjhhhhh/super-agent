# Super Agent

在 macOS 上为 Antigravity 与 Codex 提供 Super-agent 连续多任务工作模式。无需手动切换多个会话窗口或等待上一项任务结束，前台始终保持即时对话，资料调研、问题排查、测试验证与代码开发在后台并行推进并汇总结果。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg">
  <img alt="Super Agent 连续多任务工作架构" src="docs/assets/architecture.svg">
</picture>

> 网页版架构图：[docs/assets/architecture.html](docs/assets/architecture.html)

## 核心特性

- **连续对话，多任务并行**：支持 `agy app`、`agy cli` 与 `codex cli`。无需等上一个任务结束即可继续下达新指令，简单问答即时回复，复杂的调研、排障、测试与开发自动分派到后台并行推进，完成后把结果同步回当前对话。
- **工作区隔离与按需交付**：只读调研、诊断与本地任务直接回传结论；涉及并发修改同一代码仓的任务自动分配独立 `git worktree` 互不覆盖，校验通过后可按需本地保留、合入或创建 GitHub / Gitea PR。
- **随时接管与跨端协同**：后台任务可在任意窗口接管继续操作，也能在 Antigravity 与 Codex 之间迁移进度；遇到权限审批或关键决策时主动提醒前台拍板。
- **常驻在线与异常恢复**：常驻服务遇到系统休眠、进程卡顿或环境报错时自动暂停并保留现场，支持按角色配置模型与可选 Token 用量上限。

## 快速开始

### 环境要求

- macOS，Node.js `>= 24.0.0`
- 已安装并登录 `codex` 与/或 `agy` CLI
- 如需自动创建 PR：安装并登录 `gh`（GitHub）或 `tea`（Gitea）（可选）
- 可选：安装 `rex` 查看实时分屏观察面板

### 安装与启用

先满足上述前置条件，再按场景选择一种启动方式：

1. **生产常驻安装**（部署至独立发布目录并自动加载 `launchd` 与 Hook）：

```sh
npm install && npm link
super-agent deploy
```

2. **本地开发直跑**（指向当前源码仓库；此时 `doctor` 中 `launchdPointsToRelease` 为 `false` 属预期）：

```sh
npm install && npm link
super-agent install-launchd
super-agent install-hooks
```

3. **接入宿主 MCP**：`install-hooks` 不会自动写入 MCP 配置。stdio 宿主将 MCP Server 指向 `bin/router-mcp-bridge.mjs`（可传 `--surface`），HTTP 直连宿主指向 `http://127.0.0.1:<port>/mcp`。

4. **检查与开启**：首次启动后运行 `super-agent doctor` 核验。安装后默认处于 `passthrough` 原生直通，需执行 `super-agent on` 才开启自动路由。

完整步骤、最小配置示例与卸载顺序见[用户操作手册](docs/USER-GUIDE.md)。

### 日常命令

```sh
super-agent on                  # 开启自动路由（复杂任务转入后台）
super-agent off                 # 关闭自动路由（不影响已在运行的后台任务）
super-agent agy                 # 启动 AGY CLI 包装器（空闲时实时回投后台回执）
super-agent codex               # 启动 Codex CLI 包装器（空闲时实时回投后台回执）
super-agent status --all        # 查看全部后台任务状态（默认折叠 14 天前终态）
super-agent takeover T-01       # 模式 1：本机终端接管隔离会话（agy --conversation / codex resume）
super-agent takeover T-01 --surface S --session ID --workspace D --revision N  # 模式 2：转交前台与未确认回执（加 --scope/--cross-system 可跨池迁移）
super-agent rex                 # 打开只读分屏观察面板
```

与直接运行 `agy` 或 `codex` 相比，包装器会挂载原终端空闲实时回投监听；AGY App 直接打开应用内使用，无需包装器。运行 `super-agent --help` 查看全部子命令与参数。

## 开发与验证

```sh
npm run hooks:install           # 启用仓库校验钩子
npm run check && npm run verify # 运行类型检查、静态护栏与测试
npm run verify:isolated         # 在隔离环境执行全量回归
```

本机隔离回归、真机验收路径与退出判据见[本机可靠性验收指南](docs/LOCAL-ACCEPTANCE.md)。

## 文档导航

| 想了解什么 | 入口 |
| --- | --- |
| 安装、开关、日常命令、配置与排障 | [用户操作手册](docs/USER-GUIDE.md) |
| 完整系统架构、模块职责与接口契约 | [架构设计说明书](docs/ARCHITECTURE.md) |
| 本机可靠性目标、体验分级与验收顺序 | [本机可靠性方案](docs/LOCAL-RELIABILITY-PLAN.md) |
| 任务派发策略与权限规格 | [Assignment 与 Policy 规格](docs/ASSIGNMENT-POLICY.md) |
| 核心不变量与安全边界 | [核心不变量与边界](docs/INVARIANTS-AND-BOUNDARIES.md) |
| 实现状态与本机可靠性验收 | [实现与验收状态](docs/IMPLEMENTATION-STATUS.md) · [本机可靠性验收指南](docs/LOCAL-ACCEPTANCE.md) |
| 领域术语与长期架构决策 | [领域词汇表](GLOSSARY.md) · [架构决策记录](docs/adr/) |

## 致谢与许可

领域模型与核心状态机衍生自 DeepSeek Harness Team 开源的 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT，保留于 [vendor/deepseek/](vendor/deepseek/README.md)；设计对照见[源头设计对照笔记](docs/references/super-agent-design-exploration.md)）。

本项目自有代码采用 [MIT License](LICENSE)。
