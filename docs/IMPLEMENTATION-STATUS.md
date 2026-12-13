# Super Agent 非云端实现与验收状态（单一进度真源）

本文档记录 `feat/sa-full-local` 分支（隔离工作树 `.scratch/sa-full`）上全部 17 项非云端目标的实时核对、实现位置、测试入口、外部证据与剩余限制。每次完成一个 Wave 必须先刷新本表并验证全量测试，再进入下一 Wave。

## 1. 实时核对快照（Wave 1 · P0 基线）

- **核对时间**：2026-12-13 UTC
- **工作树与分支**：
  - 正式工作区 `/Users/pjh/code/super-agent`：`main`（`4f44854`）—— 未修改
  - 开发工作树 `.scratch/sa-reliability`：`fix/sa-reliability`（`a675e0c`，保留原 `.testhome/`）—— 未修改
  - 加固工作树 `.scratch/sa-reliability-fix`：`fix/sa-reliability-hardening`（`9995eb7`，合并 `db7dc1f` + `a675e0c` + 6 项 R2 修复）—— 未修改
  - 本任务隔离工作树 `.scratch/sa-full`：`feat/sa-full-local`（基于 `9995eb7` 创建）
- **两分支整合核对**：共同基线 `f2caedd`；`9995eb7` 已完整整合 `db7dc1f` 与 `a675e0c`（覆盖 `src/domain.ts`、`src/http-mcp.ts`、`src/outbox-relay.ts`、`src/forge-channel.ts`、`src/source-poller.ts`、`src/store.ts`、`src/cli.ts`、`src/inbox.ts`、`src/workspace-manager.ts`、`src/independent-watchdog.ts` 及全部对应测试），`vendor/deepseek/core/` 无任何修改。
- **正式 Mac 策略**：`~/.local/state/super-agent/auto-route-policy.json` 版本 7，`defaultMode: "passthrough"`，三端均为 `"inherit"`；未操作正式账号、正式工单（含 T-10、T-11）或正式 Coordinator。
- **技能可用性**：本环境未安装 `sharpen`、`reframe`、`improve-codebase-architecture` 独立技能包，已按同等工程原则落实（一手源核对、用户体验定义、跨模块授权/代次/恢复边界审查）；`work-eval`、`diagnosing-bugs`、`codebase-design`、`domain-modeling`、`app-acceptance`、`benchmark-checklist`、`blast-radius`、`doc-maintenance`、`technical-writing`、`humanizer-zh` 可用。
- **本机二进制**：`/Users/pjh/.local/bin/codex`（`0.177.3`）、`/Users/pjh/.local/bin/agy`（`1.5.29`）。
- **状态枚举（严格五选一）**：`未实现` | `已实现待验证` | `隔离验证通过` | `真实宿主验证通过` | `外部条件阻塞`。

## 2. 17 项非云端目标追踪矩阵

| 编号与目标 | 原始设计章节 / 依据 | 用户可观察最终行为 | 当前实现位置与涉及模块 | 正常 / 失败 / 重启断线验收场景 | 当前测试入口 / 结果 / 外部证据 | 当前状态 | 剩余限制与下一项具体动作 |
|---|---|---|---|---|---|---|---|
| **01 全局 Router 与连续协作** | 原文 §1、§2.1；`local-codex/design.md` | 一条消息拆多张稳定 Ticket，后台运行期间继续输入、定向改单/暂停/查询，重放不重单 | `src/domain.ts`, `src/http-mcp.ts`, `bin/auto-route-hook.mjs` | 正常：拆 10 单+改第 3+停第 6+查第 8；失败：同 `opId` 异意图报错；重启：SQLite 持久化恢复 | `verification/coordinator-mcp-cli.test.ts`, `verification/assignment-policy.test.ts`；Wave 1 基线通过（166/166） | `隔离验证通过` | 待在 Wave 2 补单消息拆 10 单端到端联合验收用例 |
| **02 Worker、Subagent 与 Agent Team** | 原文 §2.2；用户要求 | 父工单可派生权限收敛的子工单，取消/暂停级联传播，子未静默阻止父完工，结果与异常聚合 | `src/adapters/*`, `src/domain.ts`, `src/contracts.ts` | 正常：父派多子并聚合；失败：子扩权/终态父派生被拒；重启：父子索引落库 | 尚缺父子工单生命周期与级联测试 | `未实现` | Wave 2 实现 `spawnChildTicket`、`getSubtaskTree`、`sa_spawn_subtask`、级联控制与完工守卫 |
| **03 并发和资源调度** | 原文 §2、§7；ADR 0003 | 三端独立并发池、优先级防饥饿、429 退避、排队原因可解释、同仓 worktree 隔离、单池阻塞不影响他池 | `src/domain.ts`, `src/http-mcp.ts`, `src/workspace-manager.ts` | 正常：10 单并发或给出 `queueReason`；失败：429 与单池挂起不堵他池；重启：租约与 dirty 保留 | `verification/reliability.test.ts`, `verification/worktree-forge.test.ts`；基线通过 | `已实现待验证` | Wave 2 补 `priority` 调度、`explainQueueReason` 与 10 单并发测试 |
| **04 计算、状态与执行环境分离（本机）** | 原文 §5（云端后置）；`LOCAL-RELIABILITY-PLAN.md` | 工单/授权/执行/报告/审批/Outbox 持久化，崩溃后接回原执行或进 `needs_reconcile` | `src/store.ts`, `src/domain.ts`, `src/workspace-manager.ts` | 正常：重启接回；失败：无句柄不盲目重跑；重启：8 节点崩溃注入 | `verification/reliability.test.ts`, `verification/assignment-policy.test.ts`；基线通过 | `已实现待验证` | Wave 2 新增 `verification/crash-matrix.test.ts` 覆盖全部 8 崩溃节点 |
| **05 两层事件过滤** | 原文 §3.1；`local-codex/design.md` | 确定性过滤（来源/实例/账号/作者/目录/机器人）后才语义评估，支持事件撤回、乱序检测、本机测试/构建事件 | `src/source-poller.ts`, `src/local-source.ts`, `src/settings.ts` | 正常：五类来源+GitHub/Gitea；失败：越权/机器人/重放冲突拒收；重启：游标与去重落库 | `verification/local-source.test.ts`, `verification/delivery-policy.test.ts`；基线通过 | `已实现待验证` | Wave 3 补事件撤回（`retracted`）、乱序标记（`outOfOrder`）与本机 CI 构建摘要 |
| **06 Thread 多对多订阅** | 原文 §3.2 | 一事件投多单、一单订多 Thread、Fast/Slow Path、单票退订不影响他票，外部评论不恢复暂停写单 | `src/domain.ts`, `src/local-source.ts`, `src/source-poller.ts` | 正常：多对多扇出各一次；失败：外部事件不恢复暂停/不替代审批；重启：订阅持久化 | `verification/local-source.test.ts`, `verification/assignment-policy.test.ts`；基线通过 | `隔离验证通过` | Wave 3 与 8 跳召回、撤回事件联合复验 |
| **07 Inline、Spill 与链式召回** | 原文 §3.3 | 紧凑摘要、分页读取、14 天归档折叠、沿 Trigger→Thread→Decision→Ticket→Assignment→Report→Evidence→Delivery 逐跳召回 | `src/domain.ts`, `src/http-mcp.ts`, `src/store.ts` | 正常：跨月召回与分页；失败：裸引用跨目录越权被拒；重启：SQLite 引用完整 | `verification/perf-and-compact.test.ts`, `verification/decision-memory.test.ts`；基线通过 | `已实现待验证` | Wave 3 补齐 `delivery:<id>` 第 8 跳 `Delivery` 审计记录与权限校验 |
| **08 主动行动和静默试修** | 原文 §3.4 | 只读预查、显式预授权规则（目录/来源/有效期/次数/撤回）、独立 worktree 试修、验证产物与命令、不推送不外发 | `src/domain.ts`, `src/workspace-manager.ts`, `src/local-source.ts` | 正常：预查+授权试修；失败：基线/范围/符号链接/验收变化拒交；重启：授权与试修落库 | `verification/trial.test.ts`（含 R2-5 符号链接越界）；基线通过 | `已实现待验证` | Wave 3 新增 `src/trial-preauth.ts` 与 `preauth grant|list|revoke` CLI |
| **09 三端原生全双工交互** | 原文 §4.1；ADR 0002、0004 | 三端空闲主动回投、忙时延后普通结果+紧急 Attention 优先+忙时独立停单、关窗重开补收 | `src/inbox.ts`, `src/codex-inbox.ts`, `src/outbox-relay.ts`, `bin/auto-route-hook.mjs` | 正常：三端九组场景；失败：前台忙时退避重试、旧确认失效；重启：重开补收 | `verification/foreground.test.ts`, `verification/native-codex.test.ts`（真实 0.177.3）, `verification/native-agy.test.ts`（真实 1.5.29） | `已实现待验证` | Wave 3 新增三端九组联合矩阵测试；真实已登录 Codex TUI/AGY App 前台显示受离线边界限制记阻塞 |
| **10 多信道交付** | 原文 §4.2 | 终端短结论、PR/邮件/日程结构化草稿、面板与 Rex，记录生成→尝试→宿主接收→原生完成→前台可见→已读（支持时） | `src/outbox-relay.ts`, `src/forge-channel.ts`, `src/panel.ts`, `src/rex-observer.ts` | 正常：投递审计全阶段；失败：发送失败不改执行终态；重启：断线重投去重 | `verification/outbox-scope.test.ts`, `verification/observer-panel.test.ts`, `verification/worktree-forge.test.ts` | `已实现待验证` | Wave 3 落地 `delivery_audit:<outboxId>` 全阶段审计；真实 GitHub/Gitea 外发后置 |
| **11 人工介入和审批** | 原文 §8.2；`local-codex/design.md` | 自然语言暂停/取消/恢复/问因、`once` 单次审批绑定全部身份与代次，拒绝默认批准与过期复用 | `src/domain.ts`, `src/http-mcp.ts`, `bin/auto-route-hook.mjs`, `src/cli.ts` | 正常：批准/拒绝/恢复/问因；失败：过期/错窗/错代次/重放拒收；重启：待审项持久化 | `verification/foreground.test.ts`, `verification/assignment-policy.test.ts`, `verification/codex-adapter.test.ts` | `已实现待验证` | Wave 3 补 Hook `恢复`/`为什么卡住` 及 `scope: 'once'` 单次审批 |
| **12 前台接管和 VPS AGY 语义** | `vps-agy/design.md`；用户要求 | 稳定前台身份、账号/项目映射、A→B→A 接管、旧窗口撤权、工作台 `startTurn` 非人工标记与独立控制 | `src/store.ts`, `src/http-mcp.ts`, `src/cli.ts` | 正常：双前台接管；失败：旧窗口/旧版本被拒；重启：持有者落库 | `verification/foreground.test.ts`（含 R2-1/R2-2）；基线通过 | `已实现待验证` | Wave 3 新增 `src/foreground-workbench.ts`；VPS 实机部署后置 |
| **13 独立 Watchdog** | 原文 §6；`LOCAL-RELIABILITY-PLAN.md` | 只读进程/账本巡检、遗留 worktree/租约/未确认交付、重复失败/无产物/Token 异常/版本漂移、自然语言问因与规则回滚 | `src/independent-watchdog.ts`, `src/watchdog.ts`, `src/cli.ts` | 正常：失联识别与 `--explain` 问因；失败：严禁自行放锁/批准/改账；重启：规则审计回滚 | `verification/independent-watchdog.test.ts`, `verification/watchdog.test.ts`；基线通过 | `已实现待验证` | Wave 4 扩展基础设施诊断、语义异常、问因接口 `sa_diagnose` 与策略回滚 |
| **14 性能、Token 与成本** | 原文 §7 | 四组消融 + 批量 + 多并发/密度 + 分区对比，记录 p50/p95/样本数/四角色分账/缺失诚实记 `null` | `verification/local-benchmark.ts`, `src/domain.ts`, `src/adapters/*` | 正常：重复 5 轮输出完整分布；失败：缺失用量不伪造为 0 | `npm run benchmark:local`（Wave 1 复跑退出 0，0 漏投/0 误派/0 重复） | `已实现待验证` | Wave 5 扩展四角色分账、多并发与单/分区 Router 实验对比；真实模型成本受离线边界限制 |
| **15 长期记忆、Router 扩展与多模型协同** | 原文 §8.1 | 候选提取→确认晋升→分类→更正→撤回→遗忘→跨月召回；四角色模型路由、复杂度、预算守卫与失败降级 | `src/decision-memory.ts`, `src/settings.ts`, `src/contracts.ts` | 正常：候选隔离与晋升/遗忘/降级；失败：预算超限/模型推断不提权；重启：跨月保留 | `verification/decision-memory.test.ts`；基线通过 | `已实现待验证` | Wave 4 扩展 `propose`/`confirm`/`forget`/`category`；Wave 5 新增 `src/model-router.ts` |
| **16 A2A 多实例协作** | 原文 §8.3 | 双独立实例间委派→接受→进度→Attention→完工验收→取消/超时/撤权→双向审计，不共享会话/凭据/记忆 | `src/local-exchange.ts`, `src/cli.ts` | 正常：双实例完整委派闭环；失败：未授权/撤权/跨实例越权硬拒；重启：审计保留 | `verification/local-exchange.test.ts`（当前仅覆盖报告引用交换） | `已实现待验证` | Wave 5 新增 `src/a2a-delegation.ts` 与 `super-agent a2a ...` 全闭环 |
| **17 隐私、身份和权限隔离** | 原文 §8.4 | 统一绑定 14 维作用域与身份，合成敏感标记全链路防泄漏（日志/提示/参数/记忆/Outbox/A2A/草稿） | `src/http-mcp.ts`, `src/domain.ts`, `src/adapters/seatbelt.ts`, `src/decision-memory.ts` | 正常：合法范围内访问；失败：越权/提示注入/敏感标记全拦截 | `verification/codex-adapter.test.ts`（Seatbelt）, `verification/outbox-scope.test.ts`；基线通过 | `已实现待验证` | Wave 5 新增 `src/privacy-guard.ts` 与全链路 canary secret 联合验收 |

## 3. 历史故障基线（必须持续全绿）

- **A/01–A/04**：`verification/assignment-policy.test.ts`、`verification/codex-adapter.test.ts`、`verification/agy-adapters.test.ts` —— `9995eb7` 全绿
- **B/05–B/08**：`verification/assignment-policy.test.ts`、`verification/reliability.test.ts`、`verification/delivery-policy.test.ts` —— `9995eb7` 全绿
- **C/09–C/10**：`verification/outbox-scope.test.ts`、`verification/reliability.test.ts` —— `9995eb7` 全绿
- **D/11**：`verification/assignment-policy.test.ts`、`verification/delivery-policy.test.ts` —— `9995eb7` 全绿
- **E/12**：`verification/reliability.test.ts` —— `9995eb7` 全绿
- **T-10 / T-11 隔离重放**：仅在隔离副本与模拟宿主中复验，正式工单 T-10/T-11 严禁再次恢复或补收 —— `9995eb7` 全绿

## 4. 进度日志

- **Wave 1（P0）**：已创建 `.scratch/sa-full`（`feat/sa-full-local` 基于 `9995eb7`）与本追踪表；下一步执行基线核验并提交检查点，随后直接进入 Wave 2（目标 01、02、03、04）。
