# Super Agent 非云端实现与验收状态（单一进度真源）

本文档记录当前分支上全部 17 项非云端目标的实现位置、测试入口、实测状态与剩余限制。

## 1. 运行环境与状态口径

- **正式策略默认值**：`DEFAULT_AUTO_ROUTE_POLICY.defaultMode === 'passthrough'`，三前台入口（`agy-app`、`agy-cli`、`codex-cli`）均为 `'inherit'`；后台执行收敛为 `agy-cli` 与 `codex-cli` 双执行池（`agy-app → agy-cli`、`agy-cli → agy-cli`、`codex-cli → codex-cli`）。离线验证均在独立隔离目录执行，不触碰正式账号与生产数据。
- **状态枚举（五选一）**：`未实现` | `已实现待验证` | `隔离验证通过` | `真实宿主验证通过` | `外部条件阻塞`。

## 2. 17 项非云端目标追踪矩阵

| 编号与目标 | 原始设计章节 / 依据 | 实现位置与涉及模块 | 测试入口与实测结果 | 当前状态 | 剩余限制 / 阻塞原因 |
|---|---|---|---|---|---|
| **01 全局 Router 与连续协作** | 原文 §1、§2.1；`local-codex/design.md` | `src/resident-router.ts`, `src/domain.ts`, `src/http-mcp.ts`（含 `POST /router/turn`、`sa_takeover`）, `bin/auto-route-hook.mjs` | `verification/l1-resident-router-c01-c10.test.ts`, `verification/subtasks-and-scheduling.test.ts`, `verification/w5-continuity-and-acceptance.test.ts`, `verification/coordinator-mcp-cli.test.ts` | `隔离验证通过` | 真实已登录三端窗口 L1.4 核心闭环（`C-01` 至 `C-10`）待实机额度与授权验证 |
| **02 Worker、Subagent 与 Agent Team** | 原文 §2.2；用户要求 | `src/subtasks.ts`, `src/domain.ts`, `src/contracts.ts`, `src/http-mcp.ts`（`sa_spawn_subtask`） | `verification/subtasks-and-scheduling.test.ts`, `verification/w1-w5-repair.test.ts`, `verification/w2-verification.test.ts`（父子汇聚释放与结构化 `reviewVerdict` 复核） | `隔离验证通过` | 真实宿主内部子代理进程回收待实机复验 |
| **03 并发和资源调度** | 原文 §2、§7；ADR 0003 | `src/domain.ts`, `src/execution-admission.ts`, `src/http-mcp.ts`, `src/workspace-manager.ts`, `src/prepare-worktree.ts` | `verification/w1-decouple.test.ts`（三入口双执行池配额隔离与限流不跨体系转移）, `verification/w1-w5-repair.test.ts`, `verification/worktree-forge.test.ts`, `verification/l0-worktree-and-review-removal.test.ts`（同仓普通只读与写工单默认自动隔离并发、`isolateWorktree: false` 冲突排队） | `隔离验证通过` | 真实多账号并发限流曲线待联调 |
| **04 计算、状态与执行环境分离（本机）** | 原文 §5（云端后置）；`LOCAL-RELIABILITY-PLAN.md` | `src/store.ts`, `src/domain.ts`, `src/workspace-manager.ts`, `src/execution-admission.ts` | `verification/crash-matrix.test.ts`, `verification/w1-w4-audit-e2e.test.ts`（`[sa-input]` 信封与 `reconcileStartup` 日志核对、迁移崩溃恢复） | `隔离验证通过` | 云端托管与跨机器常驻按边界后置 |
| **05 两层事件过滤** | 原文 §3.1；`local-codex/design.md` | `src/source-poller.ts`, `src/local-source.ts`, `src/settings.ts` | `verification/local-source.test.ts`, `verification/w1-w5-repair.test.ts`, `verification/w5-continuity-and-acceptance.test.ts`（无事件零调用、离线事件审批守卫与 Slow Path 强制入双池） | `隔离验证通过` | 真实 GitHub/Gitea/邮件/群聊/日程账号联调后置 |
| **06 Thread 多对多订阅** | 原文 §3.2 | `src/domain.ts`, `src/local-source.ts`, `src/source-poller.ts` | `verification/local-source.test.ts`, `verification/assignment-policy.test.ts`, `verification/w1-w5-repair.test.ts`（`trackLifecycle` / `contextOnly` 与 `POST /threads/lifecycle`） | `隔离验证通过` | 无新增离线缺口 |
| **07 Inline、Spill 与链式召回** | 原文 §3.3 | `src/domain.ts`, `src/delivery-audit.ts`, `src/http-mcp.ts`, `src/store.ts` | `verification/tri-surface-matrix.test.ts`, `verification/w1-w4-audit-e2e.test.ts`（`outbox:pending` / `outbox:<id>`）, `verification/w5-continuity-and-acceptance.test.ts`（`checkpoint:<id>`） | `隔离验证通过` | 无新增离线缺口 |
| **08 主动行动和静默试修** | 原文 §3.4 | `src/trial-preauth.ts`, `src/domain.ts`, `src/workspace-manager.ts`, `src/local-source.ts` | `verification/trial.test.ts`, `verification/workbench-and-preauth.test.ts`（预授权授予/消费/超次/越界/撤回） | `隔离验证通过` | 真实外部 PR 推送/合并需独立授权与平台联调 |
| **09 三端原生全双工交互** | 原文 §4.1；ADR 0002、0004 | `src/resident-router.ts`, `src/inbox.ts`, `src/codex-inbox.ts`, `src/outbox-relay.ts`, `src/adapters/*`, `bin/auto-route-hook.mjs`, `src/hooks-config.ts` | `verification/l1-resident-router-c01-c10.test.ts`（`agy-app` `user_markdown`、`agy-cli` `errorMessage.userMessage`、`codex-cli` `decision: 'block'` 与 30s 超时/8s 软超时快返）, `verification/tri-surface-matrix.test.ts`, `verification/w3-execution.test.ts`；离线真实二进制 `native-codex.test.ts` 与 `native-agy.test.ts` | `真实宿主验证通过`（离线协议层） / `外部条件阻塞`（已登录 TUI 与 AGY App 前台显示） | 受本机离线隔离边界限制，未测已登录独立 Codex TUI 与 AGY App 界面显示与 `aux_pane` 无手势 `ui/message` |
| **10 多信道交付** | 原文 §4.2 | `src/delivery-ledger.ts`, `src/delivery-audit.ts`, `src/outbox-relay.ts`, `src/forge-channel.ts`, `src/panel.ts`, `src/rex-observer.ts` | `verification/tri-surface-matrix.test.ts`, `verification/w1-w5-repair.test.ts`, `verification/w4-interactive.test.ts`, `verification/w1-w4-audit-e2e.test.ts`（防重复 PR 交付与 `OutboxRelay.acknowledge` 预检） | `隔离验证通过` | 真实外部消息/邮件/PR 发送按边界禁止 |
| **11 人工介入和审批** | 原文 §8.2；`local-codex/design.md` | `src/domain.ts`, `bin/auto-route-hook.mjs`, `src/http-mcp.ts`, `src/adapters/agy-cli.ts` | `verification/workbench-and-preauth.test.ts`, `verification/w1-w5-repair.test.ts`, `verification/w1-w4-audit-e2e.test.ts`（`takeover_review_conflict` 三选一审批） | `隔离验证通过` | AGY App 原生审批弹窗联调受离线边界限制 |
| **12 前台接管和跨体系迁移** | `vps-agy/design.md`；ADR 0003；用户要求 | `src/foreground-workbench.ts`, `src/domain.ts`, `src/http-mcp.ts`（`sa_takeover`）, `src/cli.ts` | `verification/w1-w4-audit-e2e.test.ts`, `verification/w4-interactive.test.ts`, `verification/workbench-and-preauth.test.ts` | `隔离验证通过` | VPS 实机部署与网页/SSH 跨机联调按边界后置 |
| **13 独立 Watchdog** | 原文 §6；`LOCAL-RELIABILITY-PLAN.md` | `src/independent-watchdog.ts`, `src/watchdog.ts` | `verification/w5-continuity-and-acceptance.test.ts`（`checkpoint` 活跃、`pending_review` 豁免、`host_unreachable` 与 `maxSafeRecoveries`）, `verification/independent-watchdog.test.ts`, `verification/watchdog.test.ts` | `隔离验证通过` | 真实大模型语义偏离诊断受离线无付费模型限制 |
| **14 性能、Token 与成本** | 原文 §7 | `verification/local-benchmark.ts`, `src/domain.ts`, `src/adapters/*` | `npm run benchmark:local`（四组各 5 轮 + 批处理压力，0 漏投/0 误派/0 重复） | `隔离验证通过` | 真实模型耗时、Token 与美元成本受离线边界限制，缺失诚实记 `null` |
| **15 长期记忆、Router 扩展与多模型协同** | 原文 §8.1 | `src/decision-memory.ts`, `src/model-router.ts`, `src/execution-admission.ts` | `verification/w5-continuity-and-acceptance.test.ts`（`project`/`session` 分层与 `conflictDiff`）, `verification/decision-memory.test.ts`, `verification/w1-w5-repair.test.ts` | `隔离验证通过` | 真实跨月模型召回质量与专项微调待后续授权评估 |
| **16 A2A 多实例协作** | 原文 §8.3 | `src/a2a-delegation.ts`, `src/local-exchange.ts`, `src/cli.ts` | `verification/a2a-delegation.test.ts`, `verification/local-exchange.test.ts` | `隔离验证通过` | 跨机器/跨系统用户 A2A 联调按边界后置 |
| **17 隐私、身份和权限隔离** | 原文 §8.4 | `src/privacy-guard.ts`, `src/http-mcp.ts`, `src/adapters/seatbelt.ts`, `src/decision-memory.ts`, `src/a2a-delegation.ts` | `verification/privacy-and-joint-acceptance.test.ts`, `verification/codex-adapter.test.ts`, `verification/w5-continuity-and-acceptance.test.ts`（`sa:no-workspace` 仅限 `agy-cli`） | `隔离验证通过` | 真实生产账号与云端凭据隔离待上线阶段验证 |

## 3. 历史故障与工程不变量基线

- **A/01–A/04、B/05–B/08、C/09–C/10、D/11、E/12**：全部保留并在 `npm run verify:isolated` 中持续通过。
- **工程不变量门禁（`verification/repo-invariants.test.ts`）**：强制校验 `src/`/`bin/` 与 `verification/` 零抑制注释与注释行数单向收紧基线、正式文档相对链接与架构图资产可达、README 模块索引同步，以及现状文档无过程残留或已淘汰三执行池表述。
- **T-10 / T-11**：仅在隔离副本与模拟宿主中复验通过，未操作正式工单 T-10 / T-11。

## 4. 隔离验收记录

- **L0 架构收口（内置双审移除与工作树三态隔离解耦）**：已移除内置双审/多人审查模块（`src/auto-review.ts`、`verification/p1-auto-review.test.ts` 及 CLI/MCP/Hook 对应参数与提示），保留单项复核契约（`reviewRequired` / `reviewTargetTicketId` / `review_binding` / `reviewVerdict`）与 `takeover_review_conflict`；MCP 收到已移除双审参数时显式拒绝。工作树隔离统一为三态：`isolateWorktree` 未指定时遇同仓并发占用（含 `live_read`、`exclusive_exec`、`write`）自动分配独立 `git worktree`，`true` 强制隔离，`false` 禁止自动隔离并在冲突时排队。
- **L1.1–L1.3 常驻轻量 `Router` 与三端分接（隔离通过，真机 L1.4 待验）**：新增窄接口深模块 `src/resident-router.ts` 实现单常驻轻量 `Router` 会话（默认 `routerHost: 'agy-cli'`，显式默认轻量模型 `flash` / `gpt-5.4-mini`，拒绝空值退回重模型及 `agy-app`）；真实 `agy-cli` 与 `codex-cli` 常驻会话均使用只读空 `router-empty-cwd`（`0555`）、剥离宿主敏感环境变量、`detached: true` 进程组退出（`SIGTERM`→`SIGKILL`）、`session/set_config_option` 模型回退与状态记录、仅限非策略改写 `sa_*` 协调工具的权限判定（显式拒绝 `sa_policy`）、`codex-cli` 禁用外部 MCP 与敏感文件 `'none'` 权限、`initialized` 通知与 `turn/completed` 失败透传，以及 `archivedTokenUsage`/`currentSessionTokenUsage` 分离防累计叠加虚增；补齐 `external_source` 信封禁止 `sa_policy`、写模式 `sa_memory` 及读取窗口 `outbox:*`；`src/hooks-config.ts` 将 AGY `PreInvocation` 与 Codex `UserPromptSubmit` 超时调升至 `30s`；`bin/auto-route-hook.mjs` 清退 `buildRouterDirective` 与 `Stop` `continueStop: true` 自动补挂及死代码，增加富媒体附件引导 `/direct`、三端原生终止协议、在线超时/异常不 Fail-Open 及 stdout 后 ACK。真实已登录三端窗口 L1.4（含 `aux_pane` 无手势 `ui/message`）尚未执行实测，仍维持 `外部条件阻塞`。
- **隔离回归**：`npm run typecheck && npm run verify:isolated`（Node.js `v24.14.0`，SQLite `3.51.2`，`tsc --noEmit` 退出 `0`，`tests 311 / pass 311 / fail 0 / cancelled 0 / skipped 0`，耗时 `198971ms`）。
- **离线真实二进制协议**：`SA_NATIVE_CODEX_BIN=/Users/pjh/.local/bin/codex SA_NATIVE_AGY_BIN=/Users/pjh/.local/bin/agy node --import tsx --test verification/native-codex.test.ts verification/native-agy.test.ts`（`2/2` 通过：`Antigravity ACP Server 1.6.1`、真实 `codex app-server`，耗时 `466ms`）。
