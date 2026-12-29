# L2 AGY App 核心闭环

目标：AGY App 通过[开发路线 §5](../ROADMAP.md#5-核心闭环-10-步验收清单agy-app)的 10 步验收清单，由用户亲手验收。

前置条件：L1 全部完成。规则见[开发路线](../ROADMAP.md)。

## T2.1 Agent 预跑 10 步

Status: done

在隔离实例中（方法见[本机可靠性验收指南](../LOCAL-ACCEPTANCE.md)和 `.agents/skills/verify-super-agent/SKILL.md`），用真实 AGY App 入口（`bin/auto-route-hook.mjs --host agy --event PreInvocation`，`appDataDir=antigravity`）、真实 `ResidentRouter`（`agy acp`）与真实 `agy-cli` Worker（默认 15 个 B/C 类 `features.*` 全为 `false`，隔离端口 `54791`，生产 `state.sqlite` 核验未变动：`mtimeMs=1798493307491.894`, `size=1515520`）逐步执行 10 步（基线提交 `6fe4c4d`，测试仓初始提交 `85a4dae`）。每一步记录如下：

| 步骤 | 结果（通过 / 失败 / 受限） | 证据（工单状态、窗口截图或回执原文、提交号） | 失败现象 |
|---|---|---|---|
| 1 交办 A | 通过 | 耗时 6552ms，`terminationBehavior=terminate`；回执：「已在后台安排任务：「统计 orders.csv 各颜色数量」（只读，启动中）。完成后会汇总结果。」；创建 `T-01`（`live_read`, `status=running`, `gen=1`） | — |
| 2 交办 B | 通过 | 耗时 4942ms，`terminationBehavior=terminate`；回执：「已在后台安排任务：「编写 orders.csv 颜色统计脚本 summarize.mjs 及测试」（独立 worktree，启动中）。已注明动笔写代码前会先向你确认输出格式（JSON 还是纯文本），收到确认后再继续编写。」；创建 `T-02`（`write`, `isolate_worktree=1`, `T-02-g1`）；与 `T-01` 真实并发重叠 `434ms` | — |
| 3 照常聊天 | 通过 | 耗时 2353ms，工单数 `2 -> 2`（未新建）；回执先自动补收 `T-01` 完工结果（`red: 3` / `blue: 2` / `green: 1`），再直接回答「CSV 是 Comma-Separated Values（逗号分隔值）的缩写…」 | — |
| 4 定向追加 | 失败 | 耗时 13611ms，工单数 `2 -> 2`，`T-01` 未受影响（仍 `completed`, `reqVer=1`）；同步 Hook 返回待决提问卡片 + 「已受理并交由 Router 后台处理」；Router 异步回执 `router-async:trg-40bf236d4de69e0378a79c8f` 说明「服务端要求先答复该待决确认，才能继续追加要求；请回复你的选择，我会一并把“汇总结果里加上 `total` 字段”转达给该任务。」 | 发话时 `T-02` 已在步骤 3 期间进入 `waiting`（`00:44:31.306Z`），追加未直接落入 `T-02`（`requirements_version` 仍 `1 -> 1`，未在 `sa_engine_effect` 生成 `worker_input`）；且同步回执仍称「已受理」未提示被待决确认阻塞。后续步骤 6 中 Router 将追加要求拼接进 `response_json.reply` 转达给 `T-02` |
| 5 查进度 | 通过 | 耗时 5402ms，工单数 `2 -> 2`；回执准确列出两项状态：「1. 「统计 orders.csv 各颜色数量」：已完成（共 6 条记录：`red: 3`、`blue: 2`、`green: 1`）。2. 「编写 orders.csv 颜色统计脚本 summarize.mjs 及测试」：等待中（挂起等待你确认输出格式：JSON 还是 纯文本；确认后我会一并把“加上 `total` 字段”转达给它）。」 | — |
| 6 回答提问 | 通过 | 真实 Worker B 经 `sa_worker_attention` 发起 `question`（`6342cc91-875c-4aeb-a54a-df2552f09869`，选项 `["JSON","纯文本"]`）；发话「输出 JSON」耗时 10286ms，待决事项 `pending -> resolved`（`response_json={"reply":"输出 JSON；同时请在汇总结果里加上 total 字段"}`），`T-02` `waiting -> running`，`T-01` 未受影响 | — |
| 7 暂停 | 通过 | 发话「暂停汇总脚本那个任务」耗时 4293ms；回执：「已对任务「编写 orders.csv 颜色统计脚本 summarize.mjs 及测试」发起暂停请求，正在等待当前执行轮中断并安全停机。」；`T-02` `running -> paused`，句柄 `f2408a0c914f0ec6853b64847f771c60` 变为 `stopped`（`pgid=23578`, `pgidAlive=false`），`T-01` 未受影响 | — |
| 8 重启 | 通过 | `SIGTERM` 停止隔离 daemon PID `22059`（已确认退出），同端口 `54791` 重启为 PID `25571` 并静置 4s；工单数仍为 2，`T-01` 仍 `completed`（句柄/代次仍 1），`T-02` 仍 `paused`（句柄/代次仍 1），`sa_outbox` 既有 3 条 `sent` 记录无新增无重发 | — |
| 9 恢复 | 通过 | 发话「恢复汇总脚本那个任务」耗时 6980ms；回执：「已恢复任务「编写 orders.csv 颜色统计脚本 summarize.mjs 及测试」，当前状态为启动中（`launching`），已重新调度后台执行。」；`T-02` `paused -> running`，`gen=2` 新句柄 `6f9881882232d322b5f0025c37977ac1` 的 `workspace_dir` 与暂停前完全一致（`.../home/worktrees/bc1ba282/T-02-g1`） | — |
| 10 收结果 | 失败 | 原窗收件链路达“基础可用”（发话后 `**[后台回执]**` 自动补收、`sa_outbox` `pending` `1 -> 0`，并如实标注 `T-02` 尚未合并交付；隔离环境无 GUI 语言服务器，空闲主动推送待 T2.3 实测）。隔离 worktree 中存在提交 `7e2e1d2 feat: add orders.csv color summarize script and tests`（含 `summarize.mjs` 与 `summarize.test.mjs`） | 1）`T-02` gen=2 结束为 `needs_reconcile`（Watchdog 判定 Worker 静默退出但未汇报结果，虽已留存未验收报告草稿），代码未合入主仓库（主仓仍停在 `85a4dae`），无法完成最终脚本与测试实测；2）`src/adapters/agy-report-draft.ts` 误把 Worker 初始 `<USER_REQUEST>` 提示词（含 `sa_worker_report` 与 `禁止`）抓取为 `deniedReason` 写入 `wait_reason`；3）用户回执脱敏逻辑把 `T-02` 挖空成损坏文本 `ticketId: ` 与 `sa_read report-draft:` |

不得使用替身或手工改数据库来代替真实入口；额度不足或宿主不支持时记为“受限”，不推断为通过。

## T2.2 逐项修复

Status: done（依赖 T2.1；T2.3 真机验收新增 2 项缺陷已全部修复）

- 每个失败步骤开一张子卡，追加在本节下方，标题写成“T2.2.n 步骤 X：现象”。
- 每张子卡：先从真实入口写出失败用例（回归测试必须走外部入口，不能手工 `store.saveDoc`），再修复，一张卡一个 PR。
- 修复只改 A 类和 D 类模块。如果需要动 F/B/C 类模块，停下来问用户。

### T2.2.1 步骤 10：暂停恢复后跨代重入队输入阻断新一代完工验收

Status: done

- **根因**：`gen=1` 收到 `attention_reply` 或 `follow` 后 `input_delivery` 记为 `host_accepted`（`assignmentId=A1`），但未结单时核心输入 `readAt` 仍为 `null`；暂停/重启触发 `requeueUntaken` 将其重新放回 `core.undelivered` 后，`confirmLaunch` 见旧代状态为 `host_accepted` 便跳过 `markInputsDelivered`，导致 `core.undelivered` 永不清空、`gen=2` 完工报告被 `beginVerification` 静默拒收为 `stale` 并由 Watchdog 判为 `needs_reconcile`。
- **修复**：在 [follow-inputs.ts](../../src/domain/follow-inputs.ts) 新增 `resetRequeuedInputDeliveries`，在 `ensurePendingAssignmentForResume` 与 [control.ts](../../src/domain/control.ts) `endCoreAssignmentAndRetry` 中将本次跨代重入队且归属被替换执行记录的 `host_accepted` / `in_history` 账本项重置为 `queued`（保留 `inFlightAttemptId`、`unknown` 与更高代次保护）。
- **验证**：新增 [resume-delivery.test.ts](../../verification/resume-delivery.test.ts)（含 `attention_reply`、 `follow` 跨代重入队主用例与新未投递 `follow` 对抗反例），修复前 2 项主用例稳定红灯，修复后全绿。

### T2.2.2 步骤 10：报告草稿误抓提示词拒因与回执脱敏损坏

Status: done

- **根因**：1）[agy-report-draft.ts](../../src/adapters/agy-report-draft.ts) 扫描含 `sa_worker_report` 与 `禁止` 的转录行时未排除 `USER_INPUT` / `role === 'user'` / `<USER_REQUEST>` / `[Super Agent Worker Assignment]` 行，将 Worker 初始提示词误抓为 `deniedReason`；2）[receipt-format.ts](../../src/receipt-format.ts) 对 `可通过 sa_read report-draft:T-xx 分页查看全文` 直接挖空 `T-xx`，在面向用户的回执中留下损坏引用 `sa_read report-draft:`。
- **修复**：`extractLatestReportDraftFromTranscript` 跳过用户提示词行再提取 `lastDenied`；`formatReceiptBody` 在散文脱敏前先将 `可通过 sa_read report-draft:T-xx 分页查看全文` 替换为用户可读引导（`可在侧栏面板查看或回复「查看报告草稿」`），代码块保持字节级保真。
- **验证**：新增 [report-draft-receipt.test.ts](../../verification/report-draft-receipt.test.ts)（先红后绿，含真实提示词反例、真实拒绝正例对照及代码块保真测试）。

### T2.2.3 10 步全链路隔离复验

Status: done

- **基线**：`main` `39f90ae`（含 T2.2.1 与 T2.2.2 修复）；隔离端口 `61157`，默认 15 个 B/C 类 `features.*` 全为 `false`，生产 `state.sqlite` 前后基线一致（`officialDbUntouched: true`）；完整证据见本地 `.gemini/tmp/l2-t2-2/10-step-evidence.json`。
- **结果**：**10/10 全部通过**（全程真实 `bin/auto-route-hook.mjs`、`ResidentRouter` 与 `agy-cli` Worker，零替身）：
  1. 交办 A（6397ms，`T-01` `live_read`）；2. 交办 B（7006ms，`T-02` `write`，独立 worktree `T-02-g1`，与 A 并发重叠 `129ms`）；3. 照常聊天（2004ms，自动补收 A 结果并直接答 CSV 缩写，工单数 `2 -> 2`）；
  4. 定向追加（4836ms，`T-02` 运行态实测 `reqVer: 1 -> 2`，`T-01` 未受影响仍为 `completed` / `reqVer: 1`，工单数 `2 -> 2`）；
  5. 查进度（11968ms，准确列出 `T-01` 已完成与 `T-02` 等待确认输出格式及 `total` 字段）；
  6. 回答提问（真实 `sa_worker_attention` `4dd17fb6-c55c-4b7e-93d4-a44ed3a9a28b`，答复「输出 JSON」后 `pending -> resolved`，`T-02` 恢复运行）；
  7. 暂停（4485ms，`T-02` `running -> paused`，`pgid=279` `status=stopped` / `pgidAlive=false`）；
  8. 重启（旧 PID `98971` 退出，同端口重启为 PID `2216`，`T-01` 仍 `completed`/`gen=1`，`T-02` 仍 `paused`/`gen=1`，`handles` `2 -> 2`，`outbox` `2 -> 2` 无重发）；
  9. 恢复（6565ms，`T-02` `paused -> running`，`gen=2` 复用同一 worktree `.../worktrees/eceb5668/T-02-g1`，`sameWorktree: true`）；
  10. 收结果（原窗回执达“基础可用”，`pendingOutboxAfterCount: 0`；`T-01` 与 `T-02` 均为 `completed`；`local_delivery` 已快进合入主仓 `f5f6a83c3694`，`gitStatus` 干净；主仓实跑 `summarize.mjs` 带参/无参均输出 `{"total":105,"red":50,"blue":50,"green":5}`，`node --test summarize.test.mjs` **4/4 PASS**）。

### T2.2.4 真机验收：AGY App 非用户后台唤醒误拦截导致反复取消提示与卡顿

Status: done

- **根因**：1）[auto-route-hook.ts](../../src/hooks/auto-route-hook.ts) 在 `PreInvocation` 重入检查时未区分新用户输入与非用户后台唤醒（background task / subagent / timer 写入 `.system_generated/messages/undelivered/` 的系统消息），误把旧用户消息再次路由并 `terminate` 或触发 `CancelCascadeInvocation`，使非用户消息滞留 `undelivered/` 并在每轮返回后反复重入闪现「用户已取消智能体工作」与卡顿；2）`isAlreadyInjected` 熔断位于 `effectiveMode` 判断之前，切回 `passthrough` 后仍可能误拦截重入。
- **修复**：在 [agy-runtime.ts](../../src/hooks/agy-runtime.ts) 提取 `extractPlainUserRequestText`、`inspectUndeliveredAgyMessages` 与 `isAgyNonUserReactiveWakeup`（校验 `hasStepAfterLastUser`、无 `sender === 'user'` 排队消息、存在归属当前 `sessionId` 的非用户消息且未出现新用户文本），在 [types.ts](../../src/hooks/types.ts) 补齐类型；[auto-route-hook.ts](../../src/hooks/auto-route-hook.ts) 命中非用户后台唤醒时直接放行宿主消费通知，并将 `isAlreadyInjected` 收敛至 `auto-route` 或 `[后台回执]` 凭证认领路径（同时保留 `sender === 'user'` 排队出队优先与跨会话 `recipient` 隔离）。
- **验证**：新增 [agy-hook-wakeup.test.ts](../../verification/agy-hook-wakeup.test.ts)（含后台唤醒、终结后滞留重入、`passthrough` 误拦截 3 项先红后绿用例，及新用户输入、跨会话 `recipient`、`user` 排队优先 3 项对抗反例），全链路走真实 `bin/auto-route-hook.mjs`、`CoordinatorServer` 与 mock AGY LS HTTP 服务。

### T2.2.5 真机验收：支持当前工作区内嵌套独立 Git 仓库派单与隔离交付

Status: done

- **根因**：1）[helpers.ts](../../src/router/helpers.ts) `applyTurnEnvelopeToToolArgs` 无条件将 `sa_submit.workspace` 覆盖为窗口绑定目录，[router-tools-control.ts](../../src/http/router-tools-control.ts) 亦硬拒任何不等于 `session.defaultWorkspace` 的目标目录，导致父仓窗口向内部独立嵌套 Git 仓派写单时只能在父仓建 worktree，Worker 在嵌套仓提交后触发父仓零提交门禁失败；2）若直接将 `channelRef.address.workspace` 写为子仓路径，父窗口的 `sa_status` / `sa_read` / `sa_wait` / 心跳回执与主动推送会因目录精确相等校验而失联。
- **修复**：新增 [nested-workspace.ts](../../src/nested-workspace.ts) 提供单真源判定 `inspectNestedIndependentGitRepo`（`realpath` 规范化、严格位于绑定目录内、`topLevelDir` 与 `repoCommonDir` 均位于绑定目录内且与父仓 `repoCommonDir` 不同）与 `originWorkspace` 匹配辅助函数；在 [subtasks.ts](../../src/subtasks.ts) 持久化 `ticket_meta.originWorkspace`；在 [submit.ts](../../src/domain/submit.ts)、[router-tools-control.ts](../../src/http/router-tools-control.ts)、[helpers.ts](../../src/router/helpers.ts)、[tool-schemas.ts](../../src/http/tool-schemas.ts)、[fast-path.ts](../../src/router/fast-path.ts)、[reference-reader.ts](../../src/reference-reader.ts)、[window-session-ledger.ts](../../src/window-session-ledger.ts)、[panel-data.ts](../../src/http/panel-data.ts)、[wait-queue.ts](../../src/http/wait-queue.ts)、[reconcile.ts](../../src/domain/reconcile.ts)、[handback-autorecover.ts](../../src/domain/handback-autorecover.ts)、[follow-inputs.ts](../../src/domain/follow-inputs.ts)、[domain/subtasks.ts](../../src/domain/subtasks.ts) 与 [takeover-execute.ts](../../src/domain/takeover-execute.ts) 接入 `originWorkspace` 锚定（回执投递与权限可见性锚定原发起窗口，`ticket.workspaceDir` / `worktree` / `local_delivery` 严格落于嵌套子仓；兄弟仓、父目录、非 Git 子目录、同仓子目录、符号链接逃逸、伪造 `.git` 指针及反向越权全部拒绝）。
- **验证**：新增 [nested-repo-workspace.test.ts](../../verification/nested-repo-workspace.test.ts)（含全链路子仓 worktree 自动合入与父窗回执、追加/Fast Path 答复/暂停恢复复用 worktree、以及 8 类对抗隔离反例），先红后绿 3/3 通过；全量 `npm run verify:isolated` 490/490 通过（0 失败）。

## T2.3 用户亲手验收

Status: done

- **验收版本与日期**：`63a4a7f`（`2026-12-29`），生产守护进程 `agy-app` 开启 `auto-route`，其余 15 个 B/C 类 `features.*` 保持 `false`。
- **实测过程与外部判据**（`14:29:10`–`14:31:52`，演示仓 `/Users/pjh/code/super-agent/.gemini/tmp/l2-t2-3-acceptance-repo`）：
  - 步骤 1–7 / 9：只读统计（`T-74`，`gemini-helium-high`，`26.9k` Token）与隔离写任务（`T-75`，`gemini-4-neon-high`，`214.8k` Token）并发受理；普通聊天（`CSV 是什么缩写`）直接答复不建单；等待确认态下暂存“加上 `total` 字段”并在答复 `输出 JSON` 后一并同步；暂停与恢复均正常走通。
  - 步骤 8 重启：守护进程真实重启（PID `65574 -> 76161`，`startedAt: 2026-12-29T06:30:31.418Z`，`gitSha: 63a4a7f`，`versionSkew: false`），暂停态未丢失、已完成任务 A 未重做。
  - 步骤 10 产物与原窗收件：演示仓 `main` 快进合入 `dd121be` 且工作区干净；实跑 `node summarize.mjs` 输出 `{"byColor":{"red":50,"blue":50,"green":5},"count":6,"total":105}`，`node --test summarize.test.mjs` **6/6 通过**；父仓 `super-agent` 保持 `main`（`63a4a7f`）完全干净；原窗在空闲态主动推送 `[后台回执]`（任务 A 完工、任务 B 提问、任务 B 完工），评定为 **完整可用**。
- **用户确认**：无卡顿、无「用户已取消智能体工作」误弹，确认 T2.3 全部通过。

## 遗留

- 无（T2.1 预跑遗留的空闲原窗主动推送已在 T2.3 真机验收中确认达“完整可用”）。
