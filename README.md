# Super Agent

在 macOS 上为 Antigravity 桌面应用（**AGY App**）提供 Super-agent 连续多任务工作模式。无需手动切换多个会话窗口或等待上一项任务结束，前台始终保持即时对话，资料调研、问题排查、测试验证与代码开发在后台 `agy-cli` 执行池并行推进并汇总结果。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg">
  <img alt="Super Agent 连续多任务工作架构" src="docs/assets/architecture.svg">
</picture>

本图含已关闭功能，以开发路线为准。

> 网页版架构图：[docs/assets/architecture.html](docs/assets/architecture.html)

## 核心特性

- **AGY App 主入口，多任务并行**：无需等上一个任务结束即可继续下达新指令。简单问答即时回复，复杂的调研、排障、测试与开发自动分派到后台 `agy-cli` 执行池并行推进，完成后把结果同步回原对话。
- **工作区隔离与本地交付**：只读调研、诊断与本地任务直接回传结论；涉及并发修改同一代码仓的任务自动分配独立 `git worktree` 互不覆盖，校验通过后保留或本地快进合入。
- **应用内审批与异常恢复**：遇到权限审批或关键决策时在 AGY App 侧栏置顶卡片与原对话窗快捷回复处理；常驻服务支持确定性静默探测、重启对账与按角色配置模型。
- **后置入口与暂缓功能默认关闭**：其余前台入口与外围能力通过 `settings.json` 中的 `features` 开关默认关闭、代码保留，分阶段接回计划见[开发路线](docs/ROADMAP.md)与[用户操作手册](docs/USER-GUIDE.md#已关闭功能features-开关)。

## 快速开始

### 环境要求

- macOS，Node.js `>= 24.0.0`
- 已安装并登录 `agy` CLI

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

3. **接入宿主 MCP**：`install-hooks` 不会自动写入 MCP 配置。在 AGY App 中将 stdio MCP Server 指向 `bin/router-mcp-bridge.mjs`（可传 `--surface agy-app`），HTTP 直连宿主指向 `http://127.0.0.1:<port>/mcp`。

4. **检查与开启**：首次启动后运行 `super-agent doctor` 核验。安装后默认处于 `passthrough` 原生直通，需执行 `super-agent on` 才开启自动路由。

完整步骤、最小配置示例与卸载顺序见[用户操作手册](docs/USER-GUIDE.md)。

### 日常命令

```sh
super-agent on                  # 开启自动路由（复杂任务转入后台）
super-agent off                 # 关闭自动路由（不影响已在运行的后台任务）
super-agent status --all        # 查看全部后台任务状态（默认折叠 14 天前终态）
super-agent read T-01           # 分页读取工单、报告或完整回执正文
super-agent pause T-01          # 暂停指定工单
super-agent resume T-01         # 恢复指定工单
super-agent cancel T-01         # 取消指定工单
```

运行 `super-agent --help` 查看全部子命令与参数。后置入口与暂缓功能对应的命令在 `features` 开关打开后可用，见[用户操作手册](docs/USER-GUIDE.md#已关闭功能features-开关)。

## 开发与验证

```sh
npm run hooks:install           # 启用仓库校验钩子
npm run check && npm run verify # 运行类型检查、静态护栏与测试
npm run verify:isolated         # 在隔离环境执行全量回归
```

本机隔离回归、AGY App 验收路径与退出判据见[本机可靠性验收指南](docs/LOCAL-ACCEPTANCE.md)。

## 文档导航

| 想了解什么 | 入口 |
| --- | --- |
| 安装、开关、日常命令、配置与排障 | [用户操作手册](docs/USER-GUIDE.md) |
| AGY App 核心主线架构、模块职责与接口契约 | [架构设计说明书](docs/ARCHITECTURE.md) |
| 开发路线、分层任务与核心验收清单 | [开发路线](docs/ROADMAP.md) |
| 任务派发策略与权限规格 | [Assignment 与 Policy 规格](docs/ASSIGNMENT-POLICY.md) |
| 核心不变量与安全边界 | [核心不变量与边界](docs/INVARIANTS-AND-BOUNDARIES.md) |
| 实现状态与本机可靠性验收 | [实现与验收状态](docs/IMPLEMENTATION-STATUS.md) · [本机可靠性验收指南](docs/LOCAL-ACCEPTANCE.md) |
| 领域术语与长期架构决策 | [领域词汇表](GLOSSARY.md) · [架构决策记录](docs/adr/) |

## 致谢与许可

领域模型与核心状态机衍生自 DeepSeek Harness Team 开源的 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT，保留于 [vendor/deepseek/](vendor/deepseek/README.md)；设计对照见[源头设计对照笔记](docs/references/super-agent-design-exploration.md)）。

本项目自有代码采用 [MIT License](LICENSE)。
