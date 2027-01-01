# L3 稳定使用

目标：先补齐验收流程，把用户已知的问题逐个修掉并复验收；再按架构深化评审给系统瘦身，并写一份用户看得懂的结构说明；最后才开启自动路由，日常试用 3 天。

前置条件：L2 全部完成（2026-12-29 由用户在 AGY App 亲手跑完 10 步，正式账本 `T-74`、`T-75` 为 `completed / delivered`）。规则见[开发路线](../ROADMAP.md)，重点是硬规则 8、11～14 和 [§5 整改后复验收](../ROADMAP.md#整改后复验收)。

> [!NOTE]
> 自 2026-12-31 起进入 T3.10 3 天日常试用，`agy-app` 开启 `auto-route`（老原生会话默认 `native-exempt` 免拦截，其余入口保持 `passthrough`）；试用期间发现的问题按 T3.6 格式记录。

## T3.1 本机 Token 与耗时 A/B 实测对比

Status: done

- 同一组 4 条提示词：A 组用原生单会话，B 组走 Super Agent。B 组前台等待减少 86%，端到端耗时减少 20%，总 Token 减少 28%；但有效非缓存 Token 多了 75%，原因是多开了 3 个冷启动会话。
- 详细数据见 PR #173。

## T3.2 成本优化（原 T3.3.1～T3.3.5）

Status: done

- 原 T3.3.1，只读 Worker 瘦身：专用只读 Agent 加精简提示词（#176）。
- 原 T3.3.2，Router 瘦身：零工具 Agent、续轮不重复下发规则、纯进度查询走 Fast Path（#175）。
- 原 T3.3.3，运行中追加改为轮末无损投递，并修复 `stale` 后的让轮指引（#177）。
- 原 T3.3.4，计量补齐：保留 `thinking_tokens`，补上按工作区统计的 Router Token（#174）。
- 原 T3.3.5，写 Worker 瘦身：6 个工具的专用 Agent（#178）。
- 风险：#175、#176、#178 新增了对 AGY 启动参数 `--include-default-customizations=false --agent` 和自定义 Agent 文件的依赖，由 T3.7 登记。

## T3.3 路线补丁：整改复验收与留痕

Status: done

- ROADMAP 新增硬规则 11～14（整改必须复验收、修复卡只来自真实现象、卡片限长、登记宿主内部依赖），并新增 §5“整改后复验收”。硬规则 8 改为确认必须留痕，§7 改为由 Agent 在关口停下来提醒用户。
- 本卡片已按限长规则压缩，原始数据见 PR #173～#178。
- 用户确认：2026-12-30「补丁都要做」
- 用户确认：2026-12-31「按规划会话 12-31 复审建议执行」

## T3.4 修复全量回归的正式库误报

Status: done

- 现象：`npm run verify:isolated` 508/508 全部通过，仍以退出码 1 结束，报错“检测到正式 state.sqlite 在隔离测试期间被修改”。
- 根因：`verification/isolated.mjs` 只比较正式库的 mtime；常驻守护进程即使在 `passthrough` 下也会写库，所以检查分不出“测试污染”和“守护进程正常写入”。
- 修复：守护进程在运行时不再比较 mtime，改由 `SA_REAL_OFFICIAL_HOME` 在测试进程内拦截对真实正式目录的访问；守护进程没在运行时，照旧比较 mtime。
- 验收：`verification/isolation-guard.test.ts` 经真实入口 `isolated.mjs` 覆盖 3 种情况，其中 2 种是必败反例；守护进程常驻时全量回归 511/511，退出码 0。

## T3.5 补做复核，并对成本优化做整改复验收

Status: done

- 1 交办 A｜R1通过 / R2通过｜#174-#178, #181, #184, #187
- 2 交办 B｜R1通过 / R2通过｜#174-#178, #181, #184, #187
- 3 照常聊天｜R1通过 / R2通过｜#174-#178, #181
- 4 定向追加｜R1通过 / R2通过｜#177, #181
- 5 查进度｜R1通过 / R2通过｜#175
- 6 回答提问｜R1通过 / R2通过｜#174-#178, #181
- 7 暂停｜R1通过 / R2通过｜#174-#178, #181
- 8 重启｜R1通过 / R2通过｜#174-#178, #181
- 9 恢复｜R1通过 / R2通过｜#174-#178, #181
- 10 收结果｜R1通过 / R2通过｜#181, #184, #185, #187
- 复核：2026-12-30 独立模型通过（#124～#178）；Gemini-4-Neon-High 通过（#180～#182）；2026-12-31 规划会话独立模型 通过（#186～#189 双轮同构预跑）
- 用户复验：2026-12-31 第 1 轮步骤 10 失败（T-77）→ T3.6.1/T3.6.2；`d907acd` 双轮同构预跑一致通过
- 用户确认：2026-12-31「确认第 2 轮真机复验 10 步通过」（正式账本 T-78 / T-79 completed/delivered，原窗主动回执完整可用）

## T3.6 已知问题逐项修复

Status: done

- 2026-12-31 `T-76`/`T-77`：父仓窗口指定嵌套独立仓路径，派单却绑定父仓致 `T-77` 拒写失败；`T-77` 原窗口失败回执仅显示“执行方自行报告结果待回修”，隐藏实际报错正文。
- 备注：步骤 4 追加仍触发 `interrupt: true`（PR #177 实测基准：早期同产物追加若强制不中断会多耗 ~170k Token），按既有收敛策略不回退。
- 复核：2026-12-31 规划会话 Claude Opus 5.5 整改 1 项（#183/#185 通过，#184 推断范围过宽）
- 用户确认：2026-12-31「确认」（T3.6.1～T3.6.3 全部完成并通过真机复验）

### T3.6.1 嵌套独立 Git 仓库派单 workspace 自动识别与绑定

Status: done

- 现象：2026-12-31 真机复验 `T-76`/`T-77`，父仓窗口消息明确指定嵌套验收仓路径，但 Router 省略 `workspace` 后落库仍绑定父仓。
- 根因：`sa_submit` 与 `applyTurnEnvelopeToToolArgs` 仅在显式传入子仓 `workspace` 时校验嵌套独立仓库，省略或回填父仓时未从消息文本兜底识别。
- 改动：`nested-workspace.ts` 改为逐条校验 `resolveExplicitNestedGitRepoFromTexts`（全部 task 的 `instructions` 一致指向同一嵌套独立仓才切换；越界、父仓普通路径、混派或歧义均拒切换）；`router/helpers.ts` 移除 `defaultMessage`，与 `http/router-tools-control.ts` 同口径（仅无 `tasks` 时回退 `args.message`）。
- 验收：`verification/nested-repo-workspace.test.ts` 先红后绿（5/5，覆盖混派与原文误导反例及原有 4 类反例），全量门禁与 `npm run verify` 通过。

### T3.6.2 原窗口失败回执附带实际报错正文

Status: done

- 现象：2026-12-31 `T-77` 失败时，原窗口回执仅显示 `【验收未通过】执行方自行报告结果待回修`，漏掉 Worker 上报的真实报错原因。
- 根因：`completion-gate.ts` 写入 `gate-failed-alert` Outbox 时只拼接了 `missing`，未附带 `report.summary`。
- 改动：`receipt-format.ts` 新增 `formatGateFailureAlertText`（去重、规范换行并截断至 360 字），`completion-gate.ts` 改为调用该函数。
- 验收：`verification/failed-receipt-detail.test.ts` 先红后绿（3/3，含去重与超长截断反例），全量门禁与 `npm run verify` 通过。

### T3.6.3 既有原生会话自动免拦截与单窗口常驻直通开关

Status: done

- 现象与根因：`2026-12-31` 真机会话 `797da809`（944 步原生长对话）在全局 `agy-app` 自动路由开启期间发话被零上下文 `ResidentRouter` 截胡；`resolveEffectiveMode` 仅按接入端全局生效，无既有原生会话豁免与单会话开关。
- 改动与验收：Hook 层对未进过 Super Agent 且转录已有原生模型回复的老会话默认固定 `passthrough`，并支持 `/sa session off|on|inherit|status` 单会话常驻开关；先红后绿测试、全量回归与 `--scenario 03/04` 通过。
- 1 交办 A｜R1通过 / R2通过｜#197
- 2 交办 B｜R1通过 / R2通过｜#197
- 3 照常聊天｜R1通过 / R2通过｜#197
- 4 定向追加｜R1通过 / R2通过｜#197
- 5 查进度｜R1通过 / R2通过｜#197
- 6 回答提问｜R1通过 / R2通过｜#197
- 7 暂停｜R1通过 / R2通过｜#197
- 8 重启｜R1通过 / R2通过｜#197
- 9 恢复｜R1通过 / R2通过｜#197
- 10 收结果｜R1通过 / R2通过｜#197
- 复核：2026-12-31 规划会话独立模型 §7.2 通过（#196～#198 代码、门禁与双轮同构预跑）
- 用户确认：2026-12-31「确认」（4 步真机复验通过：老会话 a4e040f2 native-exempt、新会话 263822eb 派单 T-82 completed/sent、/direct 回归与 /sa session off|on 一致）

### T3.6.4 插件面板对齐 AGY App 单主线与巨型面板拆分

Status: done

- 现象：2026-12-31 `T3.10` 试用中用户指出插件页面未对齐 AGY App 主线，单端开启仍误显原生直通、已关闭的 `agy-cli`/`codex-cli` 占位并虚报 `0/20` 槽位、点击 `agy-cli` 池按 surface 错筛，且缺待合入直达与状态筛选。
- 改动：`src/http/panel-data.ts` 暴露开关与池状态；将原 2333 行 `src/panel.ts` 拆分为 `src/panel/*` 7 个子模块并移出 `SRC_FILE_LINE_ALLOWLIST`；补齐单端启停、可用池槽位、Router/Watchdog 卡片、Worker 筛选/中文化与回执全量展开。
- 验收：`verification/panel-mainline.test.ts` 与 `observer-panel.test.ts` 通过，`npm run check`、体积棘轮与主工作区 `npm run verify` 全量汇总全绿。
- 用户确认：2026-12-31「这个superagent的插件页面也要一并修复优化，这里没做」（`T3.10` 试用触发，本地提交 `4c254a0` 规范化补卡合入）

### T3.6.5 后台回执对齐 AGY App 原生回复排版与文件链接

Status: doing

- 现象与根因：2026-12-31 `T3.10` 工单 `T-83` 原窗回执全篇同字号、缺 `###` 层级、`file://` 文件徽标与代码胶囊且合入结论沉底打架；轻量 Worker 缺 AGY 原生排版指引，双出口模板分裂，`receipt-format.ts` 直接删 worktree 路径未映射。
- 改动与验收：补回轻量 AGY 原生回复规范，胶囊化交付注记与尾注，新增 `formatOutboxReceiptMarkdown` 统一双出口、映射安全 `file://` 徽标并下调 `outbox-relay` 棘轮，`completion-gate` 入账前与 `replyText` 兜底消除 `/worktrees/` 泄露；`receipt-native-style` `5/5`、全量 `532/532` 与 `--scenario 03/04` 通过。
- 1 交办 A｜R1通过 / R2通过｜#206, #207
- 2 交办 B｜R1通过 / R2通过｜#206, #207
- 3 照常聊天｜R1通过 / R2通过｜#206, #207
- 4 定向追加｜R1通过 / R2通过｜#206, #207
- 5 查进度｜R1通过 / R2通过｜#206, #207
- 6 回答提问｜R1通过 / R2通过｜#206, #207
- 7 暂停｜R1通过 / R2通过｜#206, #207
- 8 重启｜R1通过 / R2通过｜#206, #207
- 9 恢复｜R1通过 / R2通过｜#206, #207
- 10 收结果｜R1通过 / R2通过｜#206, #207
- 复核：2027-01-01 规划会话独立模型 §7.2 通过（#205～#208 代码、门禁与双轮同构预跑）

## T3.7 宿主内部依赖清单

Status: done

- 已新建 [HOST-DEPENDENCIES.md](../HOST-DEPENDENCIES.md)，按 5 大类 18 行登记 AGY `1.6.5`（支持范围 `>=1.5.29 <1.7.0`）未公开内部依赖：依赖点、所在文件、对应 AGY 版本、失效时的表现与验证。
- 验收：`git grep` 命中的 `.system_generated`、`--include-default-customizations`、自定义 Agent 文件、转录解析、ACP 启动参数、LS RPC 与 Hook 契约已全量登记。

## T3.8 架构深化评审与实施（improve-codebase-architecture）

Status: done

1. 评审：按 `improve-codebase-architecture` 技能产出深化候选报告（报告不入库）。
2. 用户选定候选后逐个追问取舍，再拆成子卡 `T3.8.n`。每张子卡都要写明删掉或合并哪些模块、哪些测试保留，以及行数变化目标。
3. 每个候选完成后，按 §7 第 3 点复核，并按 §5 复验收。

候选顺序（用户 2026-12-30 确认“按推荐的来做”）：先做候选 2（交付真相），再做候选 3（把 AGY 宿主知识收进一个 adapter，与 T3.7 合并做）。候选 1、4、5、6 等前两项复验收通过后再拆卡。
- 用户确认：2026-12-31「确认通过，上面两个也要做」（候选 2、3 真机复验收通过后收口 T3.8，候选 1/4/5/6 不在 L3 展开）

### T3.8.1 交付真相：一处记录事实、一处判定、一处措辞

Status: done

- 现象：交付结论先写成一句话放进回执，判定函数再用 3 条正则从文字里读回来（#109、#112、#114、#117 反复修）。快进失败的工单即使用户后来手动合入，也永远显示“待合入”。
- 改动：`deriveCompletedDeliveryStage` 只认交付记录、工作区检查和 Git 祖先关系，删掉散文输入和 3 条正则；提交已在主分支即判已交付。回执合入说明和通知标题统一由 `delivery-truth.ts` 生成。`src` 净减 5 行。
- 验收：`verification/delivery-truth.test.ts` 先红后绿，共 3 个用例，含伪造“已合入”和“尚未合入”两个必败反例；相关回归 19/19，形式化不变量通过。

### T3.8.2 收拢 AGY 宿主知识至单一 adapter 边界

Status: done

- 改动与验收：收拢 AGY 宿主知识至 agy-host.ts/agy-ls-client.ts/agy-model-session.ts 并下调棘轮；check、519/519 与 --scenario 03/04 通过（#192/#193）。
- 1 交办 A｜R1通过 / R2通过｜#193
- 2 交办 B｜R1通过 / R2通过｜#193
- 3 照常聊天｜R1通过 / R2通过｜#193
- 4 定向追加｜R1通过 / R2通过｜#193
- 5 查进度｜R1通过 / R2通过｜#193
- 6 回答提问｜R1通过 / R2通过｜#193
- 7 暂停｜R1通过 / R2通过｜#193
- 8 重启｜R1通过 / R2通过｜#193
- 9 恢复｜R1通过 / R2通过｜#193
- 10 收结果｜R1通过 / R2通过｜#193
- 复核：2026-12-31 规划会话独立模型 通过（#192～#193 行为不变、棘轮与清单完整）；2026-12-31 规划会话独立模型 §7.2 通过（#194 双轮同构预跑）
- 用户确认：2026-12-31「确认 T3.8.2 推荐收拢粒度、model-evidence 拆分及拆为 2 个连续 PR」；2026-12-31「确认通过，上面两个也要做」（正式账本 T-80 / T-81 completed/delivered，原窗主动回执完整可用）

## T3.9 结构说明与架构图

Status: done

- 按深化后的结构重写 `docs/ARCHITECTURE.md` 的主线部分（一页以内，写给不了解内部实现的读者），重画 README 架构图，删去“本图含已关闭功能”的提示。
- 验收：用户读完后，能说清楚一条消息从 AGY App 发出、到结果回到原窗口经过了哪几步。
- 用户确认：2026-12-31「确认 T3.9 的 5 步主线说明与新架构图清晰通过」（#201～#203）

## T3.10 开启自动路由，日常试用 3 天

Status: doing

- 已知问题清零、复验收通过后，才执行 `super-agent on --surface agy-app`。试用期间的问题按 T3.6 的格式记录。
- 开启日期：2026-12-31（`agy-app` 开启 `auto-route`，进入 3 天日常试用）。

## T3.11 L3 退出确认

Status: todo

- 3 天内没有阻断问题，用户完整重跑 10 步并确认后，切入 L4（接回 AGY CLI）。

## 遗留

- `src/report.ts`（C 类，统计报表）计算交付阶段时没有传 `isAncestorInMain`，结果可能比实时状态保守；等报表功能接回时再处理。
- `src/report.ts:285`（C 类，统计报表）用 `!handleWs.includes('/worktrees/')` 判断主目录直写，当仓库自身位于含 `/worktrees/` 的路径下跑测试时会漏计；等报表功能接回时改为对比 `repoCommonDir`/`worktreesRoot`。
