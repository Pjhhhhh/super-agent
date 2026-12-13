# Super Agent 非云端实现与验收状态（单一进度真源）

本文档记录 `feat/sa-full-local` 分支（隔离工作树 `.scratch/sa-full`）上全部 17 项非云端目标的实时核对、实现位置、测试入口、实测结果、外部证据与剩余限制。

## 1. 实时核对快照（Wave 6 终态）

- **核对时间**：2026-12-13 UTC
- **工作树与分支**：
  - 正式工作区 `/Users/pjh/code/super-agent`：`main`（`4f44854`）—— 未修改
  - 开发工作树 `.scratch/sa-reliability`：`fix/sa-reliability`（`a675e0c`，保留原 `.testhome/`）—— 未修改
  - 加固工作树 `.scratch/sa-reliability-fix`：`fix/sa-reliability-hardening`（`9995eb7`，合并 `db7dc1f` + `a675e0c` + 6 项 R2 修复）—— 未修改
  - 本任务隔离工作树 `.scratch/sa-full`：`feat/sa-full-local`（Wave 1 `5f2ad5b` → Wave 2 `e410873` → Wave 3 `001571c` → Wave 4 `5c5c2f2` → Wave 5 `48bdc83`）
- **两分支整合核对**：共同基线 `f2caedd`；`9995eb7` 已完整整合 `db7dc1f` 与 `a675e0c`（保留全部首轮加固、第二轮新特性及 R2 6 项修复），`vendor/deepseek/core/` 零改动。
- **正式 Mac 策略**：`~/.local/state/super-agent/auto-route-policy.json` 版本 7，`defaultMode: "passthrough"`，三端均为 `"inherit"`；未操作正式账号、正式工单（含 T-10、T-11）或正式 Coordinator。
- **技能可用性**：本环境未安装 `sharpen`、`reframe`、`improve-codebase-architecture` 独立技能包，已按同等工程原则落实（一手源核对、用户体验定义、跨模块授权/代次/恢复边界审查）；其余技能可用。
- **本机二进制**：`/Users/pjh/.local/bin/codex`（`0.177.3`）、`/Users/pjh/.local/bin/agy`（`1.5.29`）。
- **状态枚举（严格五选一）**：`未实现` | `已实现待验证` | `隔离验证通过` | `真实宿主验证通过` | `外部条件阻塞`。

## 2. 17 项非云端目标追踪矩阵

| 编号与目标 | 原始设计章节 / 依据 | 实现位置与涉及模块 | 测试入口与实测结果 | 当前状态 | 剩余限制 / 阻塞原因 |
|---|---|---|---|---|---|
| **01 全局 Router 与连续协作** | 原文 §1、§2.1；`local-codex/design.md` | `src/domain.ts`, `src/http-mcp.ts`, `bin/auto-route-hook.mjs` | `verification/subtasks-and-scheduling.test.ts`（10 单拆分+改第 3+停第 6+查第 8+重放幂等）、`verification/coordinator-mcp-cli.test.ts` | `隔离验证通过` | 真实已登录三端前台交互待实机授权验证 |
| **02 Worker、Subagent 与 Agent Team** | 原文 §2.2；用户要求 | `src/subtasks.ts`, `src/domain.ts`, `src/contracts.ts`, `src/http-mcp.ts`（`sa_spawn_subtask`） | `verification/subtasks-and-scheduling.test.ts`（扩权硬拒、级联取消含 `needs_reconcile`、阻断新派生、未静默子阻止父完工、结果聚合） | `隔离验证通过` | 真实宿主内部子代理进程回收待实机复验 |
| **03 并发和资源调度** | 原文 §2、§7；ADR 0003 | `src/domain.ts`（`selectRunnable` 优先级+老化防饥饿、`explainQueueReason`）、`src/http-mcp.ts` | `verification/subtasks-and-scheduling.test.ts`、`verification/reliability.test.ts`、`verification/worktree-forge.test.ts` | `隔离验证通过` | 真实多账号并发限流曲线待联调 |
| **04 计算、状态与执行环境分离（本机）** | 原文 §5（云端后置）；`LOCAL-RELIABILITY-PLAN.md` | `src/store.ts`, `src/domain.ts`, `src/workspace-manager.ts` | `verification/crash-matrix.test.ts`（8 节点崩溃注入重启对账，零盲目重复启动）、`verification/reliability.test.ts` | `隔离验证通过` | 云端托管与跨机器常驻按边界后置 |
| **05 两层事件过滤** | 原文 §3.1；`local-codex/design.md` | `src/source-poller.ts`, `src/local-source.ts`（`retracted`/`outOfOrder`/CI 摘要）、`src/settings.ts` | `verification/local-source.test.ts`、`verification/workbench-and-preauth.test.ts`、`verification/delivery-policy.test.ts` | `隔离验证通过` | 真实 GitHub/Gitea/邮件/群聊/日程账号联调后置 |
| **06 Thread 多对多订阅** | 原文 §3.2 | `src/domain.ts`, `src/local-source.ts`, `src/source-poller.ts` | `verification/local-source.test.ts`、`verification/assignment-policy.test.ts` | `隔离验证通过` | 无新增离线缺口 |
| **07 Inline、Spill 与链式召回** | 原文 §3.3 | `src/domain.ts`（`delivery:<id>` 第 8 跳）、`src/delivery-audit.ts`, `src/http-mcp.ts`, `src/store.ts` | `verification/tri-surface-matrix.test.ts`（8 跳 `delivery:<id>` 与越权拒读）、`verification/perf-and-compact.test.ts` | `隔离验证通过` | 无新增离线缺口 |
| **08 主动行动和静默试修** | 原文 §3.4 | `src/trial-preauth.ts`, `src/domain.ts`, `src/workspace-manager.ts`, `src/local-source.ts` | `verification/trial.test.ts`（含 R2-5 符号链接越界）、`verification/workbench-and-preauth.test.ts`（预授权授予/消费/超次/越界/撤回） | `隔离验证通过` | 真实外部 PR 推送/合并需独立授权与平台联调 |
| **09 三端原生全双工交互** | 原文 §4.1；ADR 0002、0004 | `src/inbox.ts`, `src/codex-inbox.ts`, `src/outbox-relay.ts`, `bin/auto-route-hook.mjs` | `verification/tri-surface-matrix.test.ts`、`verification/foreground.test.ts`；离线真实二进制 `native-codex.test.ts`（0.177.3）与 `native-agy.test.ts`（1.5.29） | `真实宿主验证通过`（离线协议层） / `外部条件阻塞`（已登录 TUI 与 AGY App 前台显示） | 受本机离线隔离边界限制，未测已登录独立 Codex TUI 与 AGY App 界面显示 |
| **10 多信道交付** | 原文 §4.2 | `src/delivery-audit.ts`, `src/store.ts`, `src/outbox-relay.ts`, `src/forge-channel.ts`, `src/panel.ts`, `src/rex-observer.ts` | `verification/tri-surface-matrix.test.ts`（生成→尝试→宿主接收→原生完成→前台可见；未报 `userReadAt` 保持 `null`）、`verification/outbox-scope.test.ts` | `隔离验证通过` | 真实外部消息/邮件/PR 发送按边界禁止 |
| **11 人工介入和审批** | 原文 §8.2；`local-codex/design.md` | `src/domain.ts`（`resolveAttention` 支持 `scope: 'once'`）、`bin/auto-route-hook.mjs`（支持 `恢复`）、`src/http-mcp.ts` | `verification/workbench-and-preauth.test.ts`、`verification/foreground.test.ts`、`verification/codex-adapter.test.ts` | `隔离验证通过` | AGY App 原生审批弹窗联调受离线边界限制 |
| **12 前台接管和 VPS AGY 语义** | `vps-agy/design.md`；用户要求 | `src/foreground-workbench.ts`, `src/store.ts`, `src/http-mcp.ts`, `src/cli.ts` | `verification/workbench-and-preauth.test.ts`（账号/执行位置/宿主机-容器映射、非人工 `startTurn`、交错接管）、`verification/foreground.test.ts` | `隔离验证通过` | VPS 实机部署与网页/SSH 跨机联调按边界后置 |
| **13 独立 Watchdog** | 原文 §6；`LOCAL-RELIABILITY-PLAN.md` | `src/independent-watchdog.ts`（`infrastructure`、`explainTicket`、策略版本化审计与回滚）、`src/watchdog.ts` | `verification/memory-and-watchdog-deep.test.ts`、`verification/independent-watchdog.test.ts`、`verification/watchdog.test.ts` | `隔离验证通过` | 真实大模型语义偏离诊断受离线无付费模型限制 |
| **14 性能、Token 与成本** | 原文 §7 | `verification/local-benchmark.ts`, `src/domain.ts`, `src/adapters/*` | `npm run benchmark:local`（四组各 5 轮 + 批处理压力，0 漏投/0 误派/0 重复） | `隔离验证通过` | 真实模型耗时、Token 与美元成本受离线边界限制，缺失诚实记 `null` |
| **15 长期记忆、Router 扩展与多模型协同** | 原文 §8.1 | `src/decision-memory.ts`（`propose`/`confirm`/`forget`/`category`/`confidence`）、`src/model-router.ts` | `verification/memory-and-watchdog-deep.test.ts`、`verification/decision-memory.test.ts`、`verification/privacy-and-joint-acceptance.test.ts` | `隔离验证通过` | 真实跨月模型召回质量与专项微调待后续授权评估 |
| **16 A2A 多实例协作** | 原文 §8.3 | `src/a2a-delegation.ts`, `src/local-exchange.ts`, `src/cli.ts` | `verification/a2a-delegation.test.ts`（委派→接受→进度→Attention→完工→撤权→重放防护→敏感拦截→双向审计）、`verification/local-exchange.test.ts` | `隔离验证通过` | 跨机器/跨系统用户 A2A 联调按边界后置 |
| **17 隐私、身份和权限隔离** | 原文 §8.4 | `src/privacy-guard.ts`, `src/http-mcp.ts`, `src/adapters/seatbelt.ts`, `src/decision-memory.ts`, `src/a2a-delegation.ts` | `verification/privacy-and-joint-acceptance.test.ts`（canary secret 全拦截）、`verification/codex-adapter.test.ts`（Seatbelt）、`verification/outbox-scope.test.ts` | `隔离验证通过` | 真实生产账号与云端凭据隔离待上线阶段验证 |

## 3. 历史故障基线复验

- **A/01–A/04、B/05–B/08、C/09–C/10、D/11、E/12**：全部保留并在 `npm run verify:isolated`（**188/188**）中持续通过。
- **T-10 / T-11**：仅在隔离副本与模拟宿主中复验通过，未操作正式工单 T-10 / T-11。

## 4. 真实入口验收与接线修复

- 新增端到端验收：`verification/real-entrypoint-acceptance.test.ts`（已接入 `verification/e2e.ts`），经真实 CLI、HTTP、MCP、Hook 子进程验证：
  - `src/cli.ts`：`spawn-subtask`、`preauth grant|list|revoke`、`trial --preauth`、`watchdog --explain|--policy-apply|--policy-history|--rollback`、`a2a delegate|accept|progress|attention|answer|complete|revoke|audit`、`approve --once-approval`。
  - `src/http-mcp.ts`：新增 `sa_diagnose`、`GET /watchdog/explain`、`GET /router/delivery-audit`；`compactTicketForRouter()` 透传 `queueReason` / `priority` / `parentTicketId` / `childTicketIds`；`sa_resolve_attention` 支持 `scope: 'once'`；`/router/foreground` `trial` 转发 `preauthId`；`parseTaskInputs()` 转发 `priority` / `budgetTokens` / `complexity`。
  - `bin/auto-route-hook.mjs`：新增 `为什么卡住 T-xx` / `查看原因 T-xx` 调用 `GET /watchdog/explain`，并验证 `pause_requested` 阶段拒绝提前 `恢复`、静默落定 `paused` 后允许 `恢复`。
  - `src/domain.ts`：`startTrial()` 接线 `preauthId` 预授权消费；`resolveRoleModel()` 接线 `selectRoleModel()` 与 Token 预算超限阻断 `beginLaunch()`。
  - `src/inbox.ts`：向 Coordinator 上报 `deliveryStages`（`nativeCompletedAt` / `foregroundVisibleAt`，`userReadAt` 诚实保持 `null`）。
  - `src/decision-memory.ts` / `src/local-source.ts`：长期记忆保存前 `assertNoSecrets()` 强拦截，本地草稿 `draft()` 经 `scanAndRedactSecrets()` 自动脱敏。
- 已移除 `.scratch/sa-full/node_modules` 临时符号链接，依赖向上解析正常。

## 5. 最终验证记录

- **隔离回归**：`cd .scratch/sa-full && npm run verify:isolated`（`tsc --noEmit` 退出 0，`tests 188 / pass 188 / fail 0 / cancelled 0 / skipped 0`，耗时 `40427ms`）。
- **代码审查修复回归**：新增 `verification/review-hardening.test.ts`（4 条），闭环修复 `725b2f9` 审查发现的全部 P0/P1/P2 问题（预算超限隔离不阻塞同池、`/watchdog/explain` / `/router/delivery-audit` / `sa_diagnose` / Hook 跨目录隔离、A2A 角色方向/过期/取消、Watchdog 动态策略生效与原子写及 `T-1`/`T-10` worktree 精准匹配、`preauth` 防覆盖、`fallbackModels` 接线、Outbox 与启动提示词脱敏、`local-source` 撤回重放返回 `retracted`、`POST /router/foreground` 工作台接管、`sa_status` `subtaskTree`、`paths.ts` 路径工具去重、`GLOSSARY.md` 父子工单术语对齐）。
- **离线真实二进制协议**：`SA_NATIVE_CODEX_BIN=/Users/pjh/.local/bin/codex SA_NATIVE_AGY_BIN=/Users/pjh/.local/bin/agy node --import tsx --test verification/native-codex.test.ts verification/native-agy.test.ts`（2/2 通过：`Antigravity ACP Server 1.5.29`、真实 `codex app-server`）。
- **本地基准**：`npm run benchmark:local`（退出 0，四组各 5 轮均 `unfinished: 0, undelivered: 0, repeated: 0, misrouted: 0, overDeadline: 0`）。
- **临时目录与边界核对**：`/tmp/sa-501-*` `TMP_BEFORE=915` → `TMP_AFTER=915`（零新增泄漏）；`vendor/deepseek/core/` 与 `4f44854` 零差异；正式 Mac `auto-route-policy.json` 保持版本 7、`defaultMode: "passthrough"`。
