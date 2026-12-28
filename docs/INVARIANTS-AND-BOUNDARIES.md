# 核心不变量与对抗边界表

本文档固化 Super Agent 在当前 **AGY App 核心主线**上的硬不变量与正反边界真值表。已关闭的后置入口与暂缓功能集中列在文末[已关闭功能](#已关闭功能)表；术语严格沿用 [GLOSSARY.md](../GLOSSARY.md)。

## 使用规则

- 修改任一核心域前，先核对对应硬不变量与真值表，补齐**反向/对抗用例**后再改实现。
- 涉及多处调用点的规则（如模型优先级、敏感路径清单、意图判定）收拢至单一真源后再扩用例。
- 未列为通过的真机项不得以离线单测替代，也不得提前标记正式环境可用。

---

## 1. AGY App 主入口与 `agy-cli` 执行池

**硬不变量**：当前仅开放 `agy-app` 前台入口，后台执行由 `agy-cli` 执行池（`AgyCliAdapter`）承接。`sa:no-workspace` 会话锁定 `live_read` 且不分配物理目录租约。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| `agy-app` 入口发起普通 **Ticket** | 路由至 `agy-cli` **Router** 槽位与 `agy-cli` 执行池 | 回退宿主默认重模型或派往已关闭入口 | [w1-decouple.test.ts](../verification/w1-decouple.test.ts) |
| 无目录会话 `sa:no-workspace` 请求 `write` | 拒绝或锁定 `live_read` + `agy-cli` | 分配物理目录租约或允许写入 | [w5-continuity-and-acceptance.test.ts](../verification/w5-continuity-and-acceptance.test.ts) |

`codex-cli`、`agy-cli` 前台入口与跨池限流/接管矩阵随对应开关关闭，见文末[已关闭功能](#已关闭功能)表。

---

## 2. 常驻 `Router` 回合边界、软轮转与 Fast Path 意图识别

**硬不变量**：归属明确且无歧义的祈使控制与答复走零模型 Fast Path；疑问句、引用句与歧义标题一律退回 **Router**。忙时合批严格限定同一 `turnEnvelope`。每次真实推理回合独立校验当轮新增转录记录，缺失当轮记录不得沿用上轮确认。达到软轮转阈值自动回合间轮转且不丢账本。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| 单活跃 **Ticket** 下输入 `"暂停。"`、`"恢复！"`、`"取消。"`、`"批准。"` 或 `"恢复 <精确标题> 任务"` | 命中 Fast Path（零模型调用），直接变更状态或解决 **Attention** | 绕回 **Router** 产生额外推理开销 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts)、[receipt-and-t-id-hygiene.test.ts](../verification/receipt-and-t-id-hygiene.test.ts) |
| 输入 `"取消？"`、`"暂停?"`、`"「取消」"`、`"能取消吗？"`、`"批准？"`、`"「批准」"` 或不存在的标题 | 拒绝 Fast Path，交回 **Router** 澄清；状态不变 | 剥离问号/引号后误触发控制或审批 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts)、[receipt-and-t-id-hygiene.test.ts](../verification/receipt-and-t-id-hygiene.test.ts) |
| 忙时积压来自不同 `(surface, clientSessionId, workspace)` 的请求 | 分回合按各自 `turnEnvelope` 独立执行 | 跨窗口合批导致控制工具继承错误身份 | [l1-resident-router-c01-c10.test.ts](../verification/l1-resident-router-c01-c10.test.ts) |
| 快速连续 3 回合：T1 有记录、T2 无新增记录、T3 有同秒级新记录 | T1 确认；T2 重置 `runtimeModelConfirmed: false` 且不重试；T3 重新确认 | T2 误读 T1 记录或负缓存漏读新记录 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| **Router** 达到 `35` 轮或累计缓存 `1,000,000` Token | 回合间自动软轮转新会话，保留工单、待决 **Attention** 与账本 | 丢弃在途状态或无限累积上下文 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |

---

## 3. 模型与推理档位参数优先级

**硬不变量**：模型与推理档位合并由 `resolveModelAndEffort` 统一判定。配置解析禁止静默丢弃非法字段。结单三级模型证明强门禁已关闭（见文末[已关闭功能](#已关闭功能)表，开启 `features.modelProofGate` 后生效），当前核心主线保留 `assignment_model` 与基础模型归一化检查。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| `settings.json` 含未知字段或无效 `reasoningEffort`（如 `"turbo"`） | 显式抛错拒绝加载 | 静默忽略并退回默认重模型 | [f6-model-proof-and-accounting.test.ts](../verification/f6-model-proof-and-accounting.test.ts) |
| 默认 `gemini-helium-low + low`，仅显式传 `model: 'gemini-4-neon-medium'` | 正常放行，`reasoningEffort === undefined` | 继承默认 `low` 触发冲突误拦 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| 同次显式同时传 `model: 'gemini-4-neon-medium'` 与 `reasoningEffort: 'low'` | 启动前立即抛错拒绝 | 放行到执行期耗额度后才报错 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| AGY 锁定 `gemini-helium-low`，配置返回显示名 `Gemini Helium (Low)` | `agyModelsMatch` 识别为同一模型，正常 `completed` | 直接字符串比较误判 `failed` | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |

---

## 4. 工作区 `Access Mode`、工作树三态隔离与敏感路径护栏

**硬不变量**：工作树隔离独立于审查参数，采用三态语义。敏感状态路径、`.git` 直写与目录穿越一律硬拦截。不支持的 Shell 语法直接 `reject_once` 不冻入人工审批。隔离写单完工必须完成本地 `git commit` 并通过干净度与 `baseCommit` 差异校验。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| 同仓已有租约，新写单 `isolateWorktree` 未指定 | 自动分配独立 `git worktree`（语义分支不含 `t-\d+`）并发启动 | 因存在读租约而无故阻塞写单 | [l0-worktree-and-review-removal.test.ts](../verification/l0-worktree-and-review-removal.test.ts)、[receipt-and-t-id-hygiene.test.ts](../verification/receipt-and-t-id-hygiene.test.ts) |
| 隔离写单在未提交改动或相对基线零新提交时上报 `accepted: true` | `prepareIsolatedWriteReport` 与 `LandingGate` 双层拦截 | 跳过校验产生假交付或自动提交敏感文件 | [receipt-and-t-id-hygiene.test.ts](../verification/receipt-and-t-id-hygiene.test.ts) |
| 写单显式 `isolateWorktree: true` | 强制创建独立 `git worktree` | 复用主工作目录 | [worktree-forge.test.ts](../verification/worktree-forge.test.ts) |
| 写单显式 `isolateWorktree: false` 且同仓冲突 | 禁止自动隔离，保持排队等待 | 偷偷创建独立工作树 | [l0-worktree-and-review-removal.test.ts](../verification/l0-worktree-and-review-removal.test.ts) |
| 工具尝试直写 `.git`、目录穿越或访问受管敏感凭证/状态目录 | 权限层硬拦截 | 清单漂移导致敏感路径可读写 | [agy-adapters.test.ts](../verification/agy-adapters.test.ts) |
| 工作树内存在指向主仓的受管 `node_modules` 符号链接 | 过滤未暂存受管软链（保留暂存、外链与真实文件），回收前安全解链 | 污染 `git status` 或误判为用户改动 | [dogfooding-p0-p2.test.ts](../verification/dogfooding-p0-p2.test.ts) |
| Worker 发起不支持的复杂 Shell 语法 | 直接 `reject_once` 返回可恢复拒绝 | 冻结进人工 **Attention** 挂死工单 | [agy-adapters.test.ts](../verification/agy-adapters.test.ts) |

---

## 5. 内部 `Subagent` 显式授权、父子 Token 分账与运行中取消回收

**硬不变量**：默认禁止未授权的内部委派工具。显式 `allowSubagents: true` 持久化落盘并被子工单继承。父子转录 Token 按真实关联与 `sender` 校验归集并按 `step_index` 去重。父单暂停/取消级联回收关联进程与子执行并释放并发槽。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| 未设置 `allowSubagents` 的 **Worker** 调用 `invoke_subagent` | 默认拒绝 | 隐式派生子代理耗费额度 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| 工单显式 `allowSubagents: true` 后持久化读取与派生子工单 | 权限标记保持并继承至子工单 | 重启或派生后变回 `false` | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| 父 **Worker** 派生真实内部 Subagent | 总量精确累加父子消耗并分项展示，无关会话与 **Router** 账本零混入 | 漏计子代理或重复累计 `step_index` | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| 父 **Ticket** 停止/取消（含 Subagent 已进入独立执行步骤） | 停止子会话、零残留 PID、释放槽位并如实入账已耗 Token | 残留孤儿进程继续烧 Token 或死占槽位 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |

---

## 6. `Coordinator` 重启恢复、停机排空与请求幂等

**硬不变量**：同一 `triggerId` 重放幂等不重复执行，用户主动两次同文输入视为两次独立请求。启动对账自动恢复已退出的 `running` **Ticket** 且保护 `paused` 状态。人工 `resume` 保留 `lastStopReason` 注入下一代交接摘要。有界停机不将已生效控制误报为 `failed_router`；关库后迟到回调安全忽略。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| Hook 重复投递同一 `triggerId` | 幂等去重，仅建单/追加 1 次 | 重复派发或重复执行 | [f1-f5-core.test.ts](../verification/f1-f5-core.test.ts) |
| 用户在 `>100KB` 转录下连续两次发送相同文本 | 分块扫描生成 2 个不同 `triggerId` | 窗口截断误判重放并丢消息 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| 重启前存在已静默退出的 `running` 与 `paused` **Ticket** | `reconcileStartup` 重排 `running`，保持 `paused` | `running` 僵死或误唤醒 `paused` | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| `CoordinatorServer.stop()` 期间恰有工具完成 `sa_control` | 有界排空后落盘 `reconciled_after_restart` | 记为 `failed_router` 引发误报 | [f6-model-proof-and-accounting.test.ts](../verification/f6-model-proof-and-accounting.test.ts) |
| 关库后子进程触发迟到 `exit` 回调 | 安全忽略不抛异常 | SQLite closed 异常崩溃 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |

---

## 7. `Outbox` 全双工原窗回投与投递去重

**硬不变量**：空闲原窗主动回投零前台重模型调用、零循环重入、零随机 hex nonce 暴露。窗口 `active` 或存在 `queuedSteps` 时延迟推送。`OutboxRelay` 与 `DeliveryLedger` 统一 6 级证据确认与去重，超 6 条合并保留可召回引用。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| AGY App 原窗空闲且存在 pending **Outbox** | 经 `/router/push-claim` 一次性校验替换渲染，前台重模型 `0` 调用 | 泄露随机 nonce 或死循环重入 | [f1-f5-core.test.ts](../verification/f1-f5-core.test.ts) |
| AGY App 原窗处于 `active` 或存在 `queuedSteps` | 延迟推送等待空闲后补推 | 撞车打断用户输入或丢回执 | [f1-f5-core.test.ts](../verification/f1-f5-core.test.ts) |
| 同批次超过 6 条合并 **Outbox** 消息 | 保留 `outbox:pending` 与 `outbox:<id>` 供 `sa_read` 召回全文 | 截断丢失正文无法回查 | [auto-route-and-session-usage.test.ts](../verification/auto-route-and-session-usage.test.ts) |
| SSE 推流与 `/router/heartbeat` 同时覆盖同一回执 | `DeliveryLedger` 严格去重，仅展示 1 次 | 原窗重复出现同一完工回执 | [auto-route-and-session-usage.test.ts](../verification/auto-route-and-session-usage.test.ts) |

---

## 8. `Watchdog` 确定性探测（异常自动暂停与 L2 语义诊断已关闭）

当前仅保留 `watchdog.ts` 的确定性静默探测、休眠唤醒宽限与重启对账；`waiting` / `rate_limited` / `wake_grace` / `parent_join` 豁免态保持零打扰。异常自动暂停与 L2 只读语义诊断已关闭（见文末[已关闭功能](#已关闭功能)表）。

---

## 9. AGY App 应用内审批交互

**硬不变量**：全部审批交互限定在 AGY App 应用内（侧栏 MCP App 置顶审批卡 + 原对话窗快捷回复），禁止调用 `osascript display dialog` 或系统级模态弹窗。侧栏 `sa_resolve_attention` 与原窗 Fast Path 共享同一 **Attention** 幂等锁，先到生效并唤醒 **Worker**，后到安全拒收不二次执行。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| 任意 Tab 下存在待审 **Attention** | 侧栏置顶渲染 `data-role="approval-spotlight"`，新 ID 自动展开 | 仅藏在工单 Tab 内导致无感知 | [agy-app-approval.test.ts](../verification/agy-app-approval.test.ts) |
| 调用 `sa_open_panel({ focusAttentionId })` | `structuredContent` 透传目标 ID 并高亮；无参 `{}` 正常打开 | 破坏零参启动 | [agy-app-approval.test.ts](../verification/agy-app-approval.test.ts) |
| 服务端收到 `approval` 且 `allow: true` + 显式拒绝词（如 `reject_once`） | 事务内直接拒收报错，不唤醒审批回调 | 绕过 UI 误批准拒绝请求 | [agy-app-approval.test.ts](../verification/agy-app-approval.test.ts) |
| 侧栏审批与原窗 Fast Path `"批准。"` 并发到达 | 先到唤醒，后到安全拒收，回调仅触发 `1` 次 | 双重唤醒或崩溃 | [agy-app-approval.test.ts](../verification/agy-app-approval.test.ts) |
| AGY App 空闲回投含 `kind=approval` / `kind=question` | 正文尾部附应用内快捷指引，零系统模态弹窗 | 调用系统弹窗阻塞用户 | [agy-app-approval.test.ts](../verification/agy-app-approval.test.ts) |

---

## 10. 进程组隔离与回执编号卫生

**硬不变量**：`AgyCliAdapter` 默认使用 `isolation: 'process_group'`，外层宿主沙箱包裹与硬预算自动熔断默认关闭（见文末[已关闭功能](#已关闭功能)表）。回执正文经 `receipt-format.ts` 统一双换行分段、隐藏对外裸 `T-` 编号与工作树物理路径。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| `AgyCliAdapter` 默认运行态 | `isolation: 'process_group'` 且不注入 `ARCHIFY_CHROME_NO_SANDBOX=1` | 未开外层沙箱仍错误声明沙箱隔离 | [worker-seatbelt-turbo.test.ts](../verification/worker-seatbelt-turbo.test.ts) |
| 面向用户的完工回执 | 双换行分段防折叠、隐藏验收套话/裸 `T-` 编号/worktree 绝对路径，输出紧凑弱化页脚 | 单换行折成一整段或泄露内部路径 | [receipt-and-t-id-hygiene.test.ts](../verification/receipt-and-t-id-hygiene.test.ts) |

---

## 已关闭功能

以下能力对应的不变量与代码保留在仓库中，默认由 `settings.json` `features` 关闭（全为 `false`）：

| 模块 / 能力 | 开关 | 接回层 |
|---|---|---|
| `codex-app-server` / `codex-router-driver` / `codex-transcript` / `codex-result` / `codex-inbox` | `features.codexSurface` | L5 |
| `inbox`（`agy-cli` 前台入口） | `features.agyCliSurface` | L4 |
| `domain.ts` 跨窗接管（`sa_takeover`、`/router/foreground`、`takeover`） | `features.crossSurfaceTakeover` | L4 / L5 |
| `src/adapters/seatbelt.ts` | `features.seatbelt` | L4 / L5 |
| `src/watchdog-semantic.ts` | `features.watchdogSemantic` | L6 以后 |
| `src/watchdog-anomaly.ts` | `features.watchdogAutoStop` | L6 以后 |
| `src/independent-watchdog.ts` | `features.independentWatchdog` | L6 以后 |
| `src/model-proof.ts`（三级模型证明结单强门禁） | `features.modelProofGate` | L6 以后 |
| `domain.ts` 硬预算熔断（`checkAndTripHardBudget`） | `features.hardBudget` | L6 以后 |
| `src/canary.ts` / `src/report.ts` / `src/report-metrics.ts` / `src/decision-memory.ts` / `src/source-poller.ts` / `src/local-source.ts` / `src/forge-channel.ts` / `src/forge-providers.ts` / `src/forge-delivery-runner.ts` / `src/rex-observer.ts` | 见[开发路线](ROADMAP.md)与[用户操作手册](USER-GUIDE.md#已关闭功能features-开关) | L6 以后 |

相关决策依据：[ADR 0001](./adr/0001-standalone-core-over-dsh-fork.md)、[ADR 0002](./adr/0002-protocol-control-plane-over-thin-pty.md)、[ADR 0003](./adr/0003-dual-runtime-and-dual-forge-seams.md)、[ADR 0004](./adr/0004-auto-route-policy-gate-and-session-accounting.md)。
