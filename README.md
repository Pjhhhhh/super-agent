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
super-agent off                 # 关闭自动路由（不影响已在运行的后台任务）
super-agent agy                 # 启动接收后台通知的 AGY CLI 窗口
super-agent codex               # 启动接收后台通知的 Codex CLI 窗口
super-agent status --all        # 查看全部后台任务状态
super-agent takeover <工单或会话> # 本机接管后台会话（跨窗口/跨端迁移需传 --surface/--session/--revision）
super-agent rex                 # 打开只读分屏观察面板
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
