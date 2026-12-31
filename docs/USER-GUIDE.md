# Super Agent 用户操作手册

本手册说明如何在 macOS 上安装、启用、操作、配置与停用 Super Agent（当前主入口为 **AGY App**，后台 `Worker` 走 `agy-cli` 执行池）。系统架构与接口契约见[架构设计说明书](ARCHITECTURE.md)。

## 1. 安装与启动

### 环境前置

开始前确认以下条件已满足：

- 操作系统为 macOS。
- 已安装 Node.js `>= 24.0.0`。
- 已安装并登录 `agy` CLI。

### 路径 A：生产常驻安装

日常长期使用时，推荐部署到独立发布目录（默认 `~/.local/share/super-agent/current`）并由 `launchd` 托管：

```sh
cd /path/to/super-agent
npm install
npm link
super-agent deploy
```

新版本异常需要退回上一发布目录时，执行：

```sh
super-agent deploy rollback
```

`super-agent deploy` 默认加载 `launchd` 并同步安装宿主 Hook。

### 路径 B：本地开发直跑

直接在当前源码仓库调试时，按顺序安装 `launchd` 服务与宿主 Hook：

```sh
cd /path/to/super-agent
npm install
npm link
super-agent install-launchd
super-agent install-hooks
```

本地开发路径下，`launchd` 工作目录指向源码仓库，因此 `super-agent doctor` 输出 `release.launchdPointsToRelease: false` 属于预期现象。

### 接入宿主 MCP

`super-agent install-hooks` 只写入宿主 Hook 配置，不会自动修改宿主的 MCP 配置。按宿主接入方式任选其一配置：

- **stdio 宿主（推荐）**：添加 MCP Server `super-agent`，启动命令指向仓库或发布目录的 `bin/router-mcp-bridge.mjs`（Node.js 24 可直接运行，无需额外参数），传入 `--surface agy-app`（可选 `--home <SUPER_AGENT_HOME>`）：

  ```json
  {
    "mcpServers": {
      "super-agent": {
        "command": "/path/to/node",
        "args": [
          "/path/to/super-agent/bin/router-mcp-bridge.mjs",
          "--surface",
          "agy-app"
        ]
      }
    }
  }
  ```

  桥接脚本按文件 `mtimeMs` 缓存 `~/.local/state/super-agent/daemon.json` 与 `auth.token`，遇到 `401` 或网络错误会自动刷新重试。

- **Streamable HTTP 直连宿主**：将服务地址指向 `http://127.0.0.1:<port>/mcp`（端口见 `~/.local/state/super-agent/daemon.json`），请求头携带 `Authorization: Bearer <auth.token 内容>`。

### 首次启动核验

安装与接入完成后运行只读诊断：

```sh
super-agent doctor
```

确认输出中 `daemon.online` 为 `true`、`daemon.versionSkew` 为 `false`、`hooks` 与 `settingsHealth` 无异常，且默认配置下 `features` 全部键均为 `false`。

---

## 2. 开关与日常交互

### 默认状态与自动路由开关

安装后默认策略为 `passthrough`（原生直通），前台发话直接交由宿主处理。

- 开启自动路由（复杂任务转入只读 Router 与后台 Worker）：

  ```sh
  super-agent on
  ```

- 仅针对 AGY App 开启或关闭：

  ```sh
  super-agent on --surface agy-app
  super-agent off --surface agy-app
  ```

- 全局切回原生直通（不影响已在运行的后台工单，也不阻塞显式 `sa_submit`）：

  ```sh
  super-agent off
  ```

- 查看或精细设置策略（支持 `auto-route`、`passthrough` 或入口级覆盖 `inherit`）：

  ```sh
  super-agent policy status
  super-agent policy set auto-route
  super-agent policy set inherit --surface agy-app
  ```

### 主入口交互（AGY App）

直接打开 AGY App 即可使用，无需终端包装器。待审请求统一在应用内完成：侧栏 MCP App 置顶审批卡与原对话窗快捷回复（如“批准。”“拒绝。”）共享同一幂等锁。其余前台入口已默认关闭，见文末[已关闭功能（features 开关）](#已关闭功能features-开关)。

### 老会话免拦截、单窗开关与 Fast Path

- **既有原生会话自动免拦截（`native-exempt`）**：开启 `agy-app` 自动路由后，此前已有原生模型回复且未进过 Super Agent 的老会话会自动保持 `passthrough` 直通（状态显示 `native-exempt`），不打断既有长对话上下文；如需让老会话主动接入自动路由，在窗口内发送 `/sa session on` 即可。

- **窗口内查看策略与单窗常驻模式切换**：

  - `/sa status`：查看当前接入端生效策略（`default`、`override` 与常驻服务在线状态）及当前窗口会话模式（含 `native-exempt`）。
  - `/sa session off`（或 `passthrough`）：将当前窗口固定为原生直通，不影响接入端策略，且 `[后台回执]` 仍正常投递。
  - `/sa session on`（或 `auto-route`）：将当前窗口固定为自动路由（可用于让老原生会话接入）。
  - `/sa session inherit`：恢复跟随接入端策略。
  - `/sa session status`：查看接入端模式与当前窗口模式。

- **单轮临时直通（`/direct`）**：需要临时让当前前台模型直接完成单回合任务、跳过自动路由拦截时，在消息前加 `/direct`：

  ```text
  /direct 直接帮我检查当前分支的 git diff
  ```

  `/direct` 仅签发 5 分钟单轮直通租约，回合结束或下一轮发送非 `/direct` 消息时自动失效。已进入自动路由的会话在中途使用一次 `/direct` 后，下一轮普通发话仍会回到 `auto-route`，不会被误判为老原生会话。包含图片或附件的消息建议同样以 `/direct ` 开头由前台多模态模型直接处理。

- **自然语言 Fast Path**：开启自动路由后，归属明确且无歧义的祈使短句（如“暂停。”“恢复。”“取消。”“批准。”或“恢复 <精确工单标题> 任务”）会走零模型 Fast Path 直接生效。带问号、引号或标题存在歧义的输入（如“取消？”“「批准」”）会自动退回 Router 澄清，不会误触发状态变更或审批。

---

## 3. 多任务查看、控制与审批

### 查看态势与详情

- 查看当前工作区工单态势（默认按 `archiveRetentionDays: 14` 折叠超期终态工单，活跃工单始终可见）：

  ```sh
  super-agent status
  super-agent status --all
  super-agent status --all --include-archived
  super-agent status --workspace /path/to/repo
  super-agent status --no-workspace
  ```

- 按引用分页读取事件、工单、报告或完整回执正文（当同批合并超过 6 条消息时，使用 `outbox:pending` 或 `outbox:<id>` 召回全文）：

  ```sh
  super-agent read T-01 --offset 0 --limit 20
  super-agent read outbox:pending
  super-agent read outbox:<id>
  ```

- 订阅 `events.sock` 只读实时看板：

  ```sh
  super-agent watch
  super-agent watch --once --surface agy-app
  ```

### 提交、追加与派生子工单

- 显式提交工单（默认 `--mode write`，无目录会话仅允许 `--mode live_read`）：

  ```sh
  super-agent submit --workspace /path/to/repo --mode live_read --title "排查登录超时" --message "检查 auth 模块日志与重试逻辑"
  super-agent submit --workspace /path/to/repo --mode write --isolate-worktree --message "修复重试退避上限"
  super-agent submit --no-workspace --mode live_read --surface agy-app --message "总结最近一次架构评审纪要"
  ```

- 向已有工单追加指令（扩大访问权限时会创建新工单并保留原单证据）：

  ```sh
  super-agent follow T-01 --text "补充检查超时错误码映射"
  super-agent follow T-01 --text "改为直接修复" --mode write
  ```

- 在父工单下派生权限单调收敛的子工单：

  ```sh
  super-agent spawn-subtask T-01 --title "补充单测" --text "为退避上限补边界测试" --mode write --isolate-worktree
  ```

### 控制与审批

- 暂停、恢复或取消工单：

  ```sh
  super-agent pause T-01
  super-agent resume T-01
  super-agent cancel T-01
  ```

- 处理待决 `Attention` 审批或提问（`--allow`、`--deny`、`--defer` 三选一）：

  ```sh
  super-agent approve <attentionId> --allow
  super-agent approve <attentionId> --allow --once-approval
  super-agent approve <attentionId> --deny --reply "暂不修改生产配置"
  super-agent approve <attentionId> --defer
  ```

---

## 4. 配置模型与仓库验收

### 配置文件与路径

正式配置位于 `~/.config/super-agent/settings.json`（建议权限 `0600`）。设置环境变量 `SUPER_AGENT_SETTINGS` 可覆盖配置文件路径；测试用非正式 `SUPER_AGENT_HOME` 会自动回退到 `$SUPER_AGENT_HOME/settings.json`。

### 顶层白名单与校验规则

配置解析执行严格白名单校验，未知字段或非法值会直接报错拒绝加载。顶层允许字段为：

`schemaVersion`、`listenPort`、`defaultSurface`、`routerHost`、`routing`、`guardrails`、`archiveRetentionDays`、`outboxRetentionDays`、`routerSessionArchiveDays`、`gitea`、`verification`、`diagnoseStalls`、`sources`、`pools`、`features`。

关键约定：

- 模型配置必须写在 `pools.<poolKey>.roles.<role>.model` / `reasoningEffort` 或 `pools.<poolKey>.taskModels.<simple|standard|complex|analysis>` 下。
- `reasoningEffort` 支持 5 档：`low`、`medium`、`high`、`xhigh`、`max`。模型名自带档位后缀时，禁止同时填写冲突的 `reasoningEffort`。
- `agy-app` 与 `agy-cli` 共享 `agy-cli` 池配置。
- `pools.<pool>.adapter` 属于系统按池托管字段，读取配置时会忽略用户写入值，建议在配置文件中省略。
- `verification` 以绝对仓库路径为键，值为命令参数数组列表，验收时在工单实际工作树目录执行。

### 最小可复制配置示例

```json
{
  "schemaVersion": 2,
  "defaultSurface": "agy-app",
  "routerHost": "agy-cli",
  "routing": "same-surface",
  "guardrails": {
    "maxExclusiveExec": 4
  },
  "verification": {
    "/absolute/path/to/repo": [
      ["npm", "run", "check"]
    ]
  },
  "pools": {
    "agy-cli": {
      "maxWorkers": 8,
      "roles": {
        "router": { "model": "gemini-helium-low" },
        "worker": { "model": null },
        "watchdog": { "model": null }
      },
      "taskModels": {
        "simple": { "model": "gemini-helium-low" }
      }
    }
  }
}
```

保存后设置权限：`chmod 600 ~/.config/super-agent/settings.json`。

### 已关闭功能（`features` 开关）

在 `settings.json` 顶层使用 `features` 对象控制后置入口（B 类）与暂缓功能（C 类），全部键**默认 `false`**，关闭时不删除代码：

| 开关（`features.<key>`） | 分类 | 对应模块 / 能力 | 接回层 |
|---|---|---|---|
| `codexSurface` | B | `codex-app-server`、`codex-router-driver`、`codex-transcript`、`codex-result`、`codex-inbox`、CLI `codex` 与 Codex Hook | L5 |
| `agyCliSurface` | B | `inbox`、CLI `agy` / `inbox` / `await-outbox` 与 `agy-cli` 前台 Hook（不影响 AGY App 后台 Worker） | L4 |
| `crossSurfaceTakeover` | B | `sa_takeover`、`/router/foreground`、CLI `takeover` 与 `/sa takeover` | L4 / L5 |
| `seatbelt` | B | `adapters/seatbelt.ts` 外层宿主沙箱包裹 | L4 / L5 |
| `watchdogSemantic` | C | `watchdog-semantic` 语义探测与 `diagnose` 钩子 | L6 以后 |
| `watchdogAutoStop` | C | `watchdog-anomaly` 自动暂停动作 | L6 以后 |
| `independentWatchdog` | C | `independent-watchdog`、`sa_diagnose`、`/watchdog/explain`、CLI `watchdog` 与动态策略 | L6 以后 |
| `canaryGate` | C | `canary`、CLI `canary`、`deploy --canary` 与金丝雀即时清理特判 | L6 以后 |
| `ledgerReport` | C | `report` / `report-metrics`、CLI `report` | L6 以后 |
| `decisionMemory` | C | `decision-memory`、`sa_memory` 工具与长期决定召回 | L6 以后 |
| `sourcePolling` | C | `source-poller` / `local-source`、`/sources/poll`、`/threads/lifecycle`、`sa_subscribe`、外部 `/events` 与相关 CLI | L6 以后 |
| `forgeDelivery` | C | `forge-channel` / `forge-providers` / `forge-delivery-runner`（远端 PR 创建与自动合入） | L6 以后 |
| `rexObserver` | C | `rex-observer`、CLI `rex` 分屏观察器 | L6 以后 |
| `modelProofGate` | C | `model-proof` 三级模型证明结单强门禁（保留 `assignment_model` 记录） | L6 以后 |
| `hardBudget` | C | `checkAndTripHardBudget` 硬预算自动熔断（保留 Token 用量累计） | L6 以后 |

开启单个功能示例（修改后重启 `Coordinator` 生效；可通过 `super-agent doctor` 输出的 `features` 字段核对当前状态）：

```json
{
  "features": {
    "decisionMemory": true
  }
}
```

调用已关闭的 CLI 子命令、HTTP 路由或 MCP 工具时，会返回提示 `功能已关闭，见 docs/ROADMAP.md（features.<key>）`。

---

## 5. 故障排查、备份与停用卸载

### 诊断与日志

- 运行全面只读健康检查：

  ```sh
  super-agent doctor
  ```

- 查看常驻服务日志：

  - `~/.local/state/super-agent/logs/coordinator.out.log`
  - `~/.local/state/super-agent/logs/coordinator.err.log`

### 人工核销 `needs_reconcile`

确认原执行进程及其派生写入句柄已经全部退出后，才能使用管理令牌核销卡在 `needs_reconcile` 的工单。若工单仍持有脏工作树租约，需显式追加 `--ack-dirty-lease`：

```sh
super-agent cancel T-01 \
  --confirm-no-active-execution \
  --assignment <assignmentId> \
  --reason "已确认无活跃进程"
```

如需同时确认脏租约或指定代次与前台会话，补充 `--ack-dirty-lease`、`--generation N`、`--surface S --session C --revision R`。

### 备份与回滚

- 创建一致性备份（守护进程在线时走 HTTP `/backup`，确认离线时本地执行）或查看已有备份列表：

  ```sh
  super-agent backup --reason before-upgrade
  super-agent backup --list
  ```

- 生产发布退回上一版本：

  ```sh
  super-agent deploy rollback
  ```

### 停用与卸载

按以下顺序执行，确保先停路由、再卸 Hook、最后停用后台服务：

1. 将全局路由策略切回原生直通：

   ```sh
   super-agent off
   ```

2. 卸载自动路由 Hook（卸载前自动生成备份）：

   ```sh
   super-agent install-hooks --uninstall
   ```

3. 停用并移除 `launchd` 服务定义（自动执行 `launchctl bootout` 并删除对应 plist）：

   ```sh
   super-agent install-launchd --uninstall
   ```

4. 按需删除宿主 MCP 配置中的 `super-agent` 条目，并在确认不再需要历史账本、备份与配置后清理数据目录与全局命令链接：

   ```sh
   npm unlink -g super-agent
   # 仅在确认不再需要账本、备份与配置时执行：
   rm -rf ~/.local/state/super-agent ~/.local/share/super-agent ~/.config/super-agent
   ```
