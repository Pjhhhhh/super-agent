# 核心不变量与对抗边界表

本文档固化 Super Agent 在 10 个核心域的硬不变量、正向与对抗边界真值表。后续重构、缺陷修复与终验均以此表为统一外部判据；术语严格沿用 [GLOSSARY.md](../GLOSSARY.md)。

## 使用规则

- 修改任一核心域前，先核对对应硬不变量与真值表，补齐**反向/对抗用例**后再改实现。
- 涉及多处调用点的规则（如模型优先级、敏感路径清单、证明归属、意图判定）必须收拢至单一真源后再扩用例。
- 未列为通过的真机项不得以离线单测替代，也不得提前标记正式环境可用。

---

## 1. 三端入口与双执行池生态隔离

**硬不变量**：三前台入口平等保留（`agy-app`、`agy-cli`、`codex-cli`），后台执行收敛为双执行池（`agy-cli`、`codex-cli`），禁止跨生态混用；`sa:no-workspace` 会话恒锁定 `live_read` 且仅由 `agy-cli` 承接。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| `agy-app` 或 `agy-cli` 入口发起普通 **Ticket** | 路由至 `agy-cli` **Router** 槽位与 `agy-cli` 执行池 | 派入 `codex-cli` 池或回退宿主默认重模型 | [w1-decouple.test.ts](../verification/w1-decouple.test.ts) |
| `codex-cli` 入口发起普通 **Ticket** | 路由至 `codex-cli` **Router** 槽位与 `codex-cli` 执行池 | 派入 `agy-cli` 池或混用 AGY 模型 | [w1-decouple.test.ts](../verification/w1-decouple.test.ts) |
| 子工单显式请求跨生态 `targetPool`（如 `agy-cli` 父单请求 `codex-cli`） | 立即拒绝并报错 | 静默改派或继承错误 `PoolKey` | [f1-f5-core.test.ts](../verification/f1-f5-core.test.ts) |
| 某执行池触发 `429` 限流 | 按 `Assignment` 退避，不跨体系转移 | 将 AGY 限流单自动转移至 Codex 池（或反之） | [w1-decouple.test.ts](../verification/w1-decouple.test.ts) |
| 无目录会话 `sa:no-workspace` 请求 `write` 或 `codex-cli` | 拒绝或锁定 `live_read` + `agy-cli` | 分配物理目录租约或允许写入 | [w5-continuity-and-acceptance.test.ts](../verification/w5-continuity-and-acceptance.test.ts) |

---

## 2. 常驻 `Router` 回合边界、软轮转与 Fast Path 意图识别

**硬不变量**：明确归属且无歧义的祈使控制（短句或按标题精确匹配）与答复走零模型 Fast Path；疑问句、引用句与歧义标题一律回退 **Router**；忙时合批严格限定同一 `turnEnvelope`；每次真实推理回合独立校验当轮新增转录记录，缺失当轮记录不得沿用上轮确认；达到软轮转阈值自动回合间轮转且不丢账本。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| 单活跃 **Ticket** 下输入 `"暂停。"`、`"恢复！"`、`"取消。"`、`"批准。"` 或 `"恢复 <精确标题> 任务"` | 命中 Fast Path（零模型调用），直接执行状态变更或解决 **Attention** | 绕回 **Router** 产生额外推理开销 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts)、[receipt-and-t-id-hygiene.test.ts](../verification/receipt-and-t-id-hygiene.test.ts) |
| 输入 `"取消？"`、`"暂停?"`、`"恢复？"`、`"「取消」"`、`"能取消吗？"`、`"批准？"`、`"「批准」"` 或不存在的标题 | 拒绝 Fast Path，交回 **Router** 澄清；工单与 **Attention** 状态不变 | 剥离问号/引号后误触发控制或审批 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts)、[receipt-and-t-id-hygiene.test.ts](../verification/receipt-and-t-id-hygiene.test.ts) |
| 忙时积压来自两个不同 `(surface, clientSessionId, workspace)` 的请求 | 分回合按各自 `turnEnvelope` 独立执行 | 跨窗口合批导致控制工具继承错误身份 | [l1-resident-router-c01-c10.test.ts](../verification/l1-resident-router-c01-c10.test.ts) |
| AGY / Codex 快速连续 3 回合（间隔 `<50ms`）：T1 有推理记录、T2 无新增推理记录、T3 有同秒级新记录 | T1 `runtimeModelConfirmed: true`；T2 重置 `runtimeModelConfirmed: false`、`modelEvidenceAt: null`、`modelUnconfirmed: true` 且不重试；T3 重新变为 `true` | T2 因 `1000ms` 容差误读 T1 记录或 Codex 负缓存导致 T1/T3 读不到 rollout | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| AGY/Codex **Router** 达到 `35` 轮或累计缓存 `1,000,000` Token | 回合间自动软轮转新会话，保留工单关联、待决 **Attention** 与账本 | 丢弃在途状态或持续无限累积缓存上下文 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |

---

## 3. 模型与推理档位参数优先级及三级证明链

**硬不变量**：模型与推理档位合并统一由 `resolveModelAndEffort` 判定；配置解析禁止静默丢弃非法字段；严格区分要求模型、配置确认模型、实际推理验证模型；指定精确模型或推理档位时，结单必须存在本次执行对应的真实推理记录，缺失即置 `failed` + `model_unconfirmed` 且不自动重跑。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| `settings.json` 含未知字段或无效 `reasoningEffort`（如 `"turbo"`） | 显式抛错拒绝加载 | 静默忽略并退回 `null` + 默认重模型 | [f6-model-proof-and-accounting.test.ts](../verification/f6-model-proof-and-accounting.test.ts) |
| 池默认或父单为 `gemini-helium-low + low`，子单/普通单仅显式传 `model: 'gemini-4-neon-medium'` | 正常放行，`roleModel.model === 'gemini-4-neon-medium'`，`reasoningEffort === undefined` | 继承默认 `low` 触发冲突误拦 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| 同次显式同时传 `model: 'gemini-4-neon-medium'` 与 `reasoningEffort: 'low'`（或 `gemini-helium-low` + `high`） | 启动前立即抛错拒绝（`/冲突/`） | 放行到执行期白花额度后才报错 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| Codex 池默认 `gpt-6.2-sol + low`，仅显式传无档位后缀 `model: 'gpt-6.3-astra'` | 保留池默认 `reasoningEffort === 'low'` | 丢弃默认档位 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| 均未显式指定模型与档位 | 维持池默认或父单继承值 | 随意改写默认配置 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| AGY 锁定 `gemini-helium-low`，配置确认返回显示名 `Gemini Helium (Low)` 且转录为 `gemini-helium-low` | `agyModelsMatch` 识别为同一模型，正常 `completed` | 拿显示名直接字符串比较误判为 `failed` | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| AGY 配置确认后缺乏本次真实 `PLANNER_RESPONSE`（或 Codex 缺乏 `turn_context`） | 展示 `配置已确认(缺推理记录)`；结单直接置 `failed` + `model_unconfirmed`，不自动重跑 | 仅凭 `acp_config_options` 放行 `completed` 或自动重试扣额度 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| 实证 `hostModelName` 或转录模型与锁定模型/档位不符 | 标记 `modelMismatch` / `reasoningMismatch` 并失败，防污染 `hostModelName` 遮蔽 | 用观测到的错误 `hostModelName` 反充 `expectedName` | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |

---

## 4. 工作区 `Access Mode`、工作树三态隔离与敏感路径护栏

**硬不变量**：工作树隔离完全独立于审查参数，统一为三态语义；敏感状态路径、`.git` 直写与目录穿越一律硬拦截；不支持的 Shell 语法直接 `reject_once` 不冻入人工审批；隔离写单完工必须先在工作树完成本地 `git commit` 并通过干净度与 `baseCommit` 差异校验。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| 同仓已有 `live_read` / `exclusive_exec` / `write`，新写单 `isolateWorktree` 未指定 | 自动分配独立 `git worktree`（语义分支不含 `t-\d+`）并实际并发启动 | 因存在读租约而无故阻塞写单 | [l0-worktree-and-review-removal.test.ts](../verification/l0-worktree-and-review-removal.test.ts)、[receipt-and-t-id-hygiene.test.ts](../verification/receipt-and-t-id-hygiene.test.ts) |
| 隔离写单在未提交改动或相对基线零新提交时上报 `accepted: true` | `sa_worker_report` 与 `LandingGate` 双层拦截，保持 `running` 或拒绝置 `completed`；`codex-app-server` 因沙箱保护 `.git` 只读，由 Coordinator 先校验非敏感改动（拒 `.env`/密钥/`.gemini`/`.codex`/`.scratch`）并代为提交后再核验 | 跳过 `requireClean`/`baseCommit` 产生假交付或自动提交敏感文件 | [receipt-and-t-id-hygiene.test.ts](../verification/receipt-and-t-id-hygiene.test.ts) |
| 写单显式 `isolateWorktree: true` | 强制创建独立 `git worktree` | 复用主工作目录 | [worktree-forge.test.ts](../verification/worktree-forge.test.ts) |
| 写单显式 `isolateWorktree: false` 且同仓存在冲突租约 | 禁止自动隔离，保持排队等待 | 偷偷创建独立工作树违反显式要求 | [l0-worktree-and-review-removal.test.ts](../verification/l0-worktree-and-review-removal.test.ts) |
| 工具尝试直写 `.git`、使用 `..`/`%2e%2e` 穿越、或访问 `auth.token` / `settings.json` / `cli-sessions.json` / `direct-turns` / `workerClaimsDir` / `workerTokenDir` | 权限层硬拦截 | 三处清单漂移导致任一敏感文件/目录可被读写 | [agy-adapters.test.ts](../verification/agy-adapters.test.ts) |
| Worker 调用合法工作树内相对脚本、`mkdir`/`chmod`、`git status -sb`、`git commit -a/-am`、`python3 -m unittest` | 按工作树授权自动放行 | 误拦合法本地测试与提交 | [agy-adapters.test.ts](../verification/agy-adapters.test.ts) |
| 隔离工作树内存在指向主仓的受管 `node_modules` 符号链接 | `workspace-manager.ts` 过滤未暂存 `??`/`!!` 受管软链（保留暂存、外链与真实文件检测），回收前安全解链 | 污染 `git status`、阻断 LandingGate 合入或被 Watchdog 误判为有用户改动 | [dogfooding-p0-p2.test.ts](../verification/dogfooding-p0-p2.test.ts) |
| Worker 发起不支持的复杂 Shell 语法 | 直接 `reject_once` 返回可恢复拒绝 | 冻结进人工 **Attention** 挂死工单 | [agy-adapters.test.ts](../verification/agy-adapters.test.ts) |

---

## 5. 内部 `Subagent` 显式授权、父子 Token 分账与运行中取消回收

**硬不变量**：默认禁止未授权的内部委派工具；显式 `allowSubagents: true` 必须持久化落盘并被子工单继承；父子转录 Token 按真实关联与 `sender` 校验归集并按 `step_index` 去重；父单暂停/取消必须级联回收关联进程与子执行并释放并发槽。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| 未设置 `allowSubagents` 的 **Worker** 调用 `invoke_subagent` | 默认拒绝 | 未经授权隐式派生子代理耗费额度 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| 工单显式 `allowSubagents: true` 后持久化读取与派生子工单 | 权限标记不丢失并继承至子工单 | 重启或经 `subtasks.ts` 保存后变回 `false` | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| AGY 父 **Worker**（`58,096`）派生真实内部 Subagent（`12,011`） | 工单总量计 `70,107`，分项展示 `Worker` / `Subagent`，无关会话零混入，**Router** 账本零混入 | 漏计内部子代理或重复累计 `step_index` | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| 父 **Ticket** 触发停止/取消 | 同步回收带 `SA_ASSIGNMENT_ID` 标记的脱组子进程并释放槽位 | 残留孤儿进程继续烧 Token 或死占执行槽 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| 真实宿主中 Subagent **已进入独立执行步骤**后父单取消 | 子会话停止、零残留 PID、槽位释放、已耗 Token 如实入账 | 仅测调用刚触发即取消（已于阶段 3 `b30fdbf` 闭环） | 隔离真机实证通过（`sa-stage3-verify-20261222152848`） |

---

## 6. `Coordinator` 重启恢复、停机排空与请求幂等

**硬不变量**：同一 `triggerId` 重放幂等不重复执行，用户主动两次同文输入视为两次独立请求；启动对账自动恢复退出中的 `running` **Ticket** 且保护 `paused` 状态；人工 `resume` 保留 `lastStopReason` 注入下一代交接摘要；有界停机不将已生效控制误报为 `failed_router`；关库后迟到回调安全忽略；版本 `0` 工单同样校验持有者。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| Hook 重复投递同一 `triggerId` | 幂等去重，仅建单/追加 1 次 | 重复派发或重复执行 | [f1-f5-core.test.ts](../verification/f1-f5-core.test.ts) |
| 用户在 `>100KB` 转录下连续两次主动发送相同文本（如 `"same-msg"`） | 分块扫描不截断早期 `USER_INPUT`，生成 2 个不同 `triggerId` | 因 64KB 尾部窗口误判为重放并丢消息 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| `Coordinator` 重启前存在已静默退出的 `running` 与 `paused` **Ticket** | `reconcileStartup` 将 `running` 重排至下一代完工，`paused` 保持暂停 | `running` 永久僵死或误唤醒 `paused` | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| `CoordinatorServer.stop()` 期间恰有控制工具已完成 `sa_control` | 有界排空后落盘 `reconciled_after_restart` | 记为 `failed_router` 引发误报或重复操作 | [f6-model-proof-and-accounting.test.ts](../verification/f6-model-proof-and-accounting.test.ts) |
| 关库后子进程触发迟到 `exit` 回调 | 安全忽略不抛异常 | `SQLite` closed 异常导致崩溃 | [f7-tuning-and-subagent.test.ts](../verification/f7-tuning-and-subagent.test.ts) |
| 版本 `0` 的 **Ticket** 收到未接管窗口的控制请求 | 按持有者校验拒绝越权操作 | 跳过 `revision === 0` 的窗口归属检查 | [foreground.test.ts](../verification/foreground.test.ts) |

---

## 7. `Outbox` 全双工原窗回投与投递去重

**硬不变量**：空闲原窗主动回投零前台重模型调用、零循环重入、零随机 hex nonce 暴露；窗口 `active` 或存在 `queuedSteps` 时延迟推送；`OutboxRelay` 与 `DeliveryLedger` 统一 6 级证据确认与去重，超 6 条合并保留可召回引用。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| AGY App 原窗处于空闲态且存在 pending **Outbox** | 经 `/router/push-claim` 投递 `[后台回执] 同步结果` 并一次性会话校验替换渲染，前台模型 `0` 调用 | 泄露随机 hex nonce、唤醒重模型或死循环重入 | [f1-f5-core.test.ts](../verification/f1-f5-core.test.ts) |
| AGY App 原窗处于 `active` 或存在 `queuedSteps` | 延迟推送等待空闲后补推 | 并发撞车打断用户输入或丢回执 | [f1-f5-core.test.ts](../verification/f1-f5-core.test.ts) |
| 同批次超过 6 条合并 **Outbox** 消息 | 保留 `outbox:pending` 与 `outbox:<id>` 供 `sa_read` 按需召回全文 | 截断丢失正文无法回查 | [auto-route-and-session-usage.test.ts](../verification/auto-route-and-session-usage.test.ts) |
| SSE 推流与 `/router/heartbeat` 顺风车同时覆盖同一回执 | `DeliveryLedger` 严格去重，仅展示 1 次 | 原窗重复出现同一完工回执 | [auto-route-and-session-usage.test.ts](../verification/auto-route-and-session-usage.test.ts) |
| 已完成未回投 / 已完成已确认 **Ticket** 经历重启 | 未回投自动补投；已确认不重复展示与执行 | 漏投回执或重复刷屏 | [f1-f5-core.test.ts](../verification/f1-f5-core.test.ts) |

---

## 8. `Watchdog` 零 LLM 异常快停与 L2 只读语义诊断

**硬不变量**：正常运行与 `waiting`/`rate_limited`/`wake_grace`/`parent_join` 豁免态零打扰；确定性致命环境错误（排除 `exit_code=0` 正常读报告）、高频报错打转与连读空转触发零 LLM 即时自动暂停并经 `dispatchStops` 安全停机（未静默转 `needs_reconcile` 保锁）；写单零编辑规则区分非缓存 Token 与真实用户改动数，默认交语义诊断不误杀健康多文件审计；L2 语义裁决严格只读，绝不自动改代码、绝不修改工单状态、绝不创建额外业务工单，中/高置信度偏离仅向原窗发 1 条幂等 `[Watchdog 偏离提醒]` 并受 15 分钟冷却与同指纹上限 2 次熔断保护。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| 活跃 `running` **Ticket** 正常推进或健康多文件审计（零报错、高缓存命中、多文件只读核查） | 零 LLM 规则不误暂停；语义诊断判为 `on_track`，无 Outbox 打扰 | 把健康多文件审计误判为零编辑死循环并自动暂停 | [watchdog-failfast-and-audit.test.ts](../verification/watchdog-failfast-and-audit.test.ts) |
| 真实转录含 `>=2` 次致命 PTY/EPERM/沙箱阻断错误（排除 `exit_code=0` JSON 报告）、同读取范围重复 `>=4` 次或单文件无写连读 `>=20` 次 | 零 LLM 即时 `autoStop` 暂停并经 `dispatchStops` 安全停机，写单保留工作树未提交改动提示 | 漏判死循环或把 `exit_code=0` 报告误判为致命环境错误 | [watchdog-failfast-and-audit.test.ts](../verification/watchdog-failfast-and-audit.test.ts) |
| 同一代次连续 3 份 `progress` 摘要与证据完全相同 | L1 命中 `semantic_repeated_progress`，工单保持 `running` 不进入 `needs_reconcile`，仅进入 L2 诊断 | 误将存活工单转人工核对或打断执行 | [watchdog-semantic.test.ts](../verification/watchdog-semantic.test.ts) |
| 转录活跃 `≥8` 步且同类归一化错误/拒绝签名重复 `≥3` 次 | L1 命中 `semantic_transcript_spin`，触发 L2 只读裁决 | 忽略原地重试死循环 | [watchdog-semantic.test.ts](../verification/watchdog-semantic.test.ts) |
| L2 返回 `on_track` 或 `confidence: 'low'` | 落盘 `watchdog_diagnosis` 记录，Outbox 新增 `0` 条 | 低置信度噪音打扰原窗口 | [watchdog-semantic.test.ts](../verification/watchdog-semantic.test.ts) |
| L2 返回 `looping`/`drifting`/`stalled` 且 `confidence` 为 `medium`/`high` | 落盘 `watchdog_diagnosis` 并向原窗写 1 条幂等 `[Watchdog 偏离提醒]`；工单保持 `running` 且不建新工单 | 自动停单、改代码或重复刷屏 | [watchdog-semantic.test.ts](../verification/watchdog-semantic.test.ts) |
| L2 连续命中相同工单冷却期或同指纹上限 `2` 次 | 既有熔断器拦截，返回 `blocked`，不重复调用模型 | 异常循环导致持续扣费 | [watchdog-semantic.test.ts](../verification/watchdog-semantic.test.ts) |
| L2 外部调用返回空输出或缺少转录/事件模型证据 | `confirmedModel: null`、`modelUsed: null`、`runtimeModelConfirmed: false`、`tokenUsage: null` | 用请求配置冒充已确认实际模型 | [watchdog-semantic.test.ts](../verification/watchdog-semantic.test.ts) |
| L2 产生真实 Token 消耗 | `watchdogTokenUsage` 按诊断记录 ID 去重并入 `totalTokenUsage`，无消耗时不改变 `events.sock` 14 键契约 | 漏算 Watchdog 消耗导致面板总账偏低 | [watchdog-semantic.test.ts](../verification/watchdog-semantic.test.ts) |

---

## 9. AGY App 应用内审批交互（方案 B）

**硬不变量**：全部审批交互限定在 AGY App 应用内（侧栏 MCP App 置顶审批卡 + 原对话窗快捷回复），严禁调用 `osascript display dialog` 或任何系统级模态弹窗；侧栏 `sa_resolve_attention` 与原窗 Fast Path `"批准。"`/`"拒绝。"` 共享同一 `Attention` 幂等锁，先到生效并唤醒 **Worker**，后到安全受控不二次执行。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| 任意 Tab 下存在待审 **Attention** | 侧栏置顶渲染 `data-role="approval-spotlight"`，新 `attention.id` 到达自动展开 | 仅藏在工单 Tab 内导致无感知 | [agy-app-approval.test.ts](../verification/agy-app-approval.test.ts) |
| 调用 `sa_open_panel({ focusAttentionId })` | `structuredContent` 透传 `focusAttentionId`，侧栏展开并高亮目标卡；不传参数 `{}` 仍正常打开 | 破坏既有入口 `{}` 零参启动 | [agy-app-approval.test.ts](../verification/agy-app-approval.test.ts) |
| 待审 **Attention** 携带 `options` 或正在提交 | `approval` 按意图映射（拒绝或未识别一律 `allow: false`），普通 `question` 仅传 `reply`；`resolvingIds[id]` 期间禁用按钮 | 拒绝选项误传 `allow: true` 或连点重复提交 | [agy-app-approval.test.ts](../verification/agy-app-approval.test.ts) |
| 服务端收到 `approval` 且 `allow: true` + 显式拒绝词（如 `reject_once`） | `Domain.resolveAttention` 事务内直接拒收报错，绝不唤醒原生审批回调 | 绕过 UI 误批准拒绝请求 | [agy-app-approval.test.ts](../verification/agy-app-approval.test.ts) |
| 侧栏审批与原窗 Fast Path `"批准。"` 并发/先后到达 | 先到唤醒挂起回调与工单，后到安全拒收重复处理，回调严格仅触发 `1` 次 | 双重唤醒、重复执行或崩溃 | [agy-app-approval.test.ts](../verification/agy-app-approval.test.ts) |
| AGY App 空闲回投含 `kind=approval`/`kind=question` | 推送 Markdown 尾部附带应用内快捷指引（`"批准。"`/`"拒绝。"` + 侧栏面板），零系统级模态弹窗 | 调用 `display dialog` 弹系统框 | [agy-app-approval.test.ts](../verification/agy-app-approval.test.ts) |

---

## 10. 沙箱能力诚实声明、选配非缓存预算与回执编号卫生

**硬不变量**：`AgyCliAdapter` 默认关闭内核 Seatbelt（`useSeatbelt: false`，保留 Opt-In 并保持 ACP 护栏与 `ARCHIFY_CHROME_NO_SANDBOX=1`），`capabilities.isolation` 与 Worker 提示词必须与真实 `seatbeltActive` 一致；硬预算熔断默认关闭，显式配置时按非缓存 Token（`nonCachedTokenCount`）核算并在人工 `resume` 后推进 `budgetBaseGeneration` 按新代次重计（超限未静默保锁）；回执正文经 `receipt-format.ts` 统一 `\n\n` 分段防折叠、隐藏对外裸 `T-` 编号与工作树物理路径，正常通过时省略验收套话并以紧凑弱化页脚展示模型与有效非缓存 Token。

| 输入 / 条件 | 预期行为 | 禁止退化 | 归属测试 |
|---|---|---|---|
| `AgyCliAdapter` 默认初始化（`useSeatbelt` 未设）与显式 `useSeatbelt: true` | 默认 `isolation: 'process_group'` 且提示词不宣称 OS 内核沙箱；开启且 macOS 存在 `sandbox-exec` 时 `isolation: 'seatbelt'` 并放行 Chromium 临时目录、封禁受管 `socketDir` | 未开沙箱仍报 `seatbelt` 产生能力漂移，或放行临时目录时漏封 `socketDir` | [worker-seatbelt-turbo.test.ts](../verification/worker-seatbelt-turbo.test.ts) |
| 默认配置遇到高缓存 5.09M 总 Token（非缓存 310k）或跨 40 分钟活跃执行 | 不触发硬预算熔断与提醒，维持 `running` | 按含缓存总 Token 或硬编码默认值误杀健康长任务 | [reliability-p0-p1-fixes.test.ts](../verification/reliability-p0-p1-fixes.test.ts) |
| 显式配置预算的写单超非缓存上限（或经人工 `resume` 恢复） | 未静默时转 `needs_reconcile` 保写租约；人工 `resume` 后推进 `budgetBaseGeneration` 按新代次重计不秒熔断 | 跳过静默确认直接释放写租约，或恢复时沿用旧代次累计秒停 | [reliability-p0-p1-fixes.test.ts](../verification/reliability-p0-p1-fixes.test.ts)、[dogfooding-p0-p2.test.ts](../verification/dogfooding-p0-p2.test.ts) |
| 面向用户的回执（含快进合入与分叉未快进两种场景） | 剥离机器前缀与重复标题、双换行分段防折叠、隐藏验收套话/裸 `T-` 编号/worktree 绝对路径，输出紧凑弱化页脚 | 单换行被 CommonMark 折成一整段，或未快进时泄露物理路径与内部编号 | [receipt-and-t-id-hygiene.test.ts](../verification/receipt-and-t-id-hygiene.test.ts) |

相关决策依据：[ADR 0001](./adr/0001-standalone-core-over-dsh-fork.md)、[ADR 0002](./adr/0002-protocol-control-plane-over-thin-pty.md)、[ADR 0003](./adr/0003-dual-runtime-and-dual-forge-seams.md)、[ADR 0004](./adr/0004-auto-route-policy-gate-and-session-accounting.md)。
