# Super Agent 开发路线

本文件是唯一开发计划。任何 Agent（Gemini、Codex、Claude）动手前必须先读本文件和“当前层”任务卡，只做当前层任务卡里列出的事。

**当前层：L3 稳定使用**（任务卡：[L3](roadmap/L3-stable-use.md)）

## 1. 目标

用户在 **AGY App** 一个窗口里交办多件事：后台并行执行，前台照常聊天；可以对其中一件追问、答复、暂停、恢复；重启后不丢失、不重做；结果回到原窗口，并且与实际产物一致。

做稳这一条主线以后，再按层逐个接回其他入口和外围功能。

## 2. 硬规则

1. **只做当前层**。当前层验收未通过前，不开下一层的任务。新需求、新功能或外围改动，必须先写进本文件并经用户确认，才能开始。
2. **主入口只有 AGY App**。`agy-cli` 和 `codex-cli` 两个前台入口以及 `codex-cli` 执行池，在接回之前保持现状：不改功能，不加测试。AGY App 的后台 Worker 本来就走 `agy-cli` 执行池（`AgyCliAdapter`），属于核心。
3. **暂缓功能默认关闭，不删除**。统一用 `settings.json` 的 `features` 开关控制，见 [L0](roadmap/L0-freeze-and-switches.md)。功能接回时只需打开开关、补齐验收。
4. **一个 PR 对应一张任务卡**。业务逻辑改动净增不超过 400 行。纯搬移拆分不受这个限制，但不得夹带逻辑修改。
5. **巨型文件只减不增**。凡是 `scripts/lint-guard.mjs` 中 `SRC_FILE_LINE_ALLOWLIST` 列出的文件，PR 合入后行数不得高于合入前。每次拆分完成后，把该文件的上限下调到实际行数。禁止上调上限。
6. **修复先复现**。修缺陷必须先从真实入口写出失败用例，再修到通过。新测试按功能命名，例如 `delivery.test.ts`，不再按轮次命名。
7. **不扩充验证工具本身**。除非对应一个已经复现的真实故障，否则不新增形式化不变量、场景脚本或静态守卫。
8. **验收以用户为准，确认必须留痕**。Agent 报告“通过”只是前提；用户按任务卡里的大白话清单亲手操作，看到预期结果，才算通过。用户每次确认，由 Agent 在对应卡片里写一行 `用户确认：YYYY-MM-DD「用户原话」`。缺这一行，卡片不能标 `done`，也不能修改“当前层”。
9. **提交说明写清三件事**：标题行之后，正文写“根因”“影响范围”“验证方式”各一行。
10. **同步进度**。每个 PR 合入时，更新对应任务卡的 `Status:`。换层时，同步修改本文件顶部的“当前层”。
11. **整改后必须复验收**。按 [§5 整改后复验收](#整改后复验收)执行。只要改动碰到 A 类模块，复验收没通过前就不算完成。
12. **修复卡只来自真实现象**。L3 及以后，修复卡只能来自用户记录的现象，或者已经复现的真实故障。性能、Token、耗时这类“指标改进”，必须先经用户同意写进路线，才能开卡。
13. **任务卡限长**。每张卡（含子卡）正文不超过 15 行，只写：现象、一句话根因、改动范围、验收方式、`Status:`、用户确认。数据、日志和逐步证据写在 PR 正文里，卡片只引用 PR 编号。
14. **登记宿主内部依赖**。凡是依赖 AGY 未公开的内部细节（Hook 载荷字段、`.system_generated` 目录、ACP 启动参数、自定义 Agent 文件、转录格式），都必须登记在宿主内部依赖清单 `docs/HOST-DEPENDENCIES.md` 中。新增一处依赖，要在 PR 说明里写明。AGY 升级后逐项核对。

## 3. 分层路线

| 层 | 内容 | 完成条件 |
|---|---|---|
| **L0 冻结、测绘与开关** | 测绘巨型文件职责和模块接线；加 `features` 开关；关闭暂缓功能和后置入口 | 开关生效；核心回归全绿；用户确认关闭清单 |
| **L1 定框架与拆分** | 统一工单状态模型（执行、验收、交付分开）；按职责拆分 `domain.ts`、`http-mcp.ts`、`cli.ts` 及其余超过 1000 行的核心文件 | 达到行数目标，行为不变，回归全绿 |
| **L2 AGY App 核心闭环** | 按 10 步验收清单实测 AGY App，逐项修复失败 | 用户亲手跑完 10 步并全部通过 |
| **L3 稳定使用** | 先补齐验收流程，把用户已知的问题逐个修掉并复验收；按架构深化评审给系统瘦身，重写结构说明；最后才开启自动路由，日常试用 3 天 | 已知问题清零，复验收由用户确认通过；选定的架构深化完成；3 天试用没有阻断问题 |
| **L4 接回 AGY CLI** | 打开 `agy-cli` 前台入口（与 AGY App 共用执行池，成本最低） | 同样 10 步在 AGY CLI 通过 |
| **L5 接回 Codex CLI** | 打开 `codex-cli` 前台入口和 `codex-cli` 执行池 | 同样 10 步在 Codex CLI 通过 |
| **L6 以后（按需）** | 从暂缓清单中逐个接回，每次一个，单独写任务卡 | 由对应任务卡定义 |

L3 以后的任务卡在进入该层时再写，不提前展开。

## 4. 模块分类

下表已由 L0 测绘（任务 T0.2，见 [module-map.md](roadmap/module-map.md)）核实修订并经用户确认定稿。

| 分类 | 含义 | 模块（T0.2 测绘修订版） |
|---|---|---|
| **A 核心** | AGY App 主线必需，当前层可以修改 | `domain`（不含 B/C 子簇）、`contracts`、`http-mcp`、`cli`、`resident-router`、`adapters/agy-router-driver`、`adapters/agy-cli`、`adapters/agy-model-session`、`adapters/agy-result`、`adapters/agy-report-draft`、`adapters/agy-transcript`、`adapters/process-group`、`assignment-supervisor`、`execution-admission`、`outbox-relay`、`receipt-format`、`delivery-truth`、`event-attention-gate`、`input-evidence`、`window-session-ledger`、`reference-reader`、`router-context-cache`、`subtasks`、`control-plane-ops`、`workspace-manager`、`worktree-lifecycle`、`prepare-worktree`、`workspace-guard`、`path-isolation`、`hooks/*`、`hooks-config`、`bridges/*`、`watchdog`（仅静默探测与重启对账） |
| **D 基础设施** | 共用底座，必要时可以修改 | `settings`、`paths`、`launchd`、`event-stream`、`store`、`privacy-guard`、`host-version`、`backup`、`read-only-pipe`、`cli-contracts`、`model-evidence`（基础模型与推理强度检查） |
| **F 冻结** | 保持开启，回归必须通过，不改、不扩展 | `panel`、`deploy`、`delivery-audit`、`delivery-ledger`、`model-router` |
| **B 后置入口** | 默认关闭，L4/L5 再接回 | `adapters/codex-app-server`、`adapters/codex-router-driver`、`adapters/codex-transcript`、`codex-result`、`codex-inbox`、`inbox`、`adapters/seatbelt`、`domain` 跨窗/跨池接管迁移（`takeOverExecution`、`sa_takeover`、`/router/foreground`），以及 `super-agent agy`、`super-agent codex`、`super-agent inbox`、`super-agent await-outbox` 包装器 |
| **C 暂缓** | 默认关闭，L6 以后按需接回 | `watchdog-semantic`（语义巡检）、`watchdog-anomaly`（自动暂停）、`independent-watchdog`、`canary`、`report`、`report-metrics`、`decision-memory`、`source-poller`、`local-source`、`forge-channel`、`forge-providers`、`forge-delivery-runner`、`rex-observer`、`model-proof`（三级模型证明结单强制门禁）、硬预算 |

> [!NOTE]
> T0.2 测绘定稿：关闭 C 类功能时只关“自动触发”和“结单门禁”，保留 `assignment_model`/Token、`delivery_audit`/`outbox_ack`、`watchdog` 确定性状态与 `local_delivery` 四类记录；其余（`decision_memory`、`source_cursor`、`forge_*`、`watchdog_diagnosis`、`canary` 状态）可随对应开关停止写入。完整依据见 [module-map.md](roadmap/module-map.md)。

## 5. 核心闭环 10 步验收清单（AGY App）

L2 的完成条件。在隔离实例中执行（隔离方法见[本机可靠性验收指南](LOCAL-ACCEPTANCE.md)），由用户亲手操作。

| 步骤 | 你做什么 | 应该看到什么 |
|---|---|---|
| 1 交办 A | 在 AGY App 说：“统计 `orders.csv` 各颜色数量”（只读任务） | 几秒内收到“已受理”，可以继续输入 |
| 2 交办 B | 接着说：“写一个汇总脚本 `summarize.mjs` 并加测试”（写任务） | 也收到“已受理”；两项在后台同时运行 |
| 3 照常聊天 | 问一个普通问题，例如“CSV 是什么缩写” | 直接得到回答，不新增任务 |
| 4 定向追加 | 说：“汇总结果里加上 total 字段” | 只有任务 B 收到这条要求，A 不受影响 |
| 5 查进度 | 说：“两项任务进度怎么样” | 准确列出两项各自的状态 |
| 6 回答提问 | 后台任务提问时（例如“输出 JSON 还是纯文本”），在原窗口直接回答 | 只有提问的那一项继续执行 |
| 7 暂停 | 说：“暂停汇总脚本那个任务” | 显示“已暂停”，并且真正停下；另一项不受影响 |
| 8 重启 | 重启 Super Agent 服务 | 已完成的不重做，暂停的仍然暂停，已送达的输入不重发 |
| 9 恢复 | 说：“恢复汇总脚本那个任务” | 从原工作区继续完成 |
| 10 收结果 | 等任务完成 | 原窗口收到结果；结果里说的提交、文件和测试与实际一致；没合入的明确标注“未合入” |

原窗口收件按四级评定：**完整可用**（空闲时主动显示）、**基础可用**（下次发话时自动补收）、**部分可用**（只有通知）、**未通过**（必须手动查询）。第 10 步至少达到“基础可用”。

### 整改后复验收

用户验收通过以后，任何改动都可能把已经通过的步骤改坏。所以凡是改到 A 类模块的 PR，合入后都按下面的顺序走：

1. **Agent 预跑**：在隔离实例里重跑 10 步，结果按“步骤｜通过/失败｜PR 编号”写进当前卡片，每步一行。只要有失败，就先开修复卡，不进入下一步。预跑必须与用户真机同构：隔离实例中建临时父 Git 仓（`.gitignore` 含 `.gemini/`），嵌套演示仓放在 `<父仓>/.gemini/tmp/` 下，Hook 载荷 `workspace=父仓`，10 句话原样使用用户真机文本（含“在目录 `<嵌套仓>`”）；独立跑 2 轮，任一轮失败或两轮结果不一致都按失败处理。
2. **攒批上限**：已合入但还没经用户复验收的卡，最多 3 张。到了上限，Agent 必须停下来，不再开新卡。按第 4 点由复验失败生成的修复卡不受攒批上限限制；达到上限期间禁止开 `T3.7`、`T3.8.n` 等非修复卡。
3. **用户复验收**：Agent 告诉用户要复验哪几步、改了什么。用户在 AGY App 里亲手操作，结果按硬规则 8 留痕。
4. **失败处理**：用户复验失败的步骤，原样记成一张修复卡，修好以后回到第 1 步。

层验收（换层之前）一律由用户完整重跑 10 步，不能只跑部分步骤。

## 6. 交接方式（给执行的 Agent）

1. 先读 `AGENTS.md`、本文件，以及当前层任务卡。
2. 选当前层第一张 `Status: todo` 的任务卡，改为 `Status: doing` 后开工。
3. 一张卡对应一个分支、一个 PR。按 `AGENTS.md` 的门禁跑完检查后合入，再把卡改为 `Status: done`。
4. 遇到任务卡没写到的决定，例如要关闭某个模块、要改变行为，停下来问用户，不自己扩大范围。
5. 发现当前层以外的问题，只在当前任务卡末尾的“遗留”里记一行，不顺手修。
6. 遇到需要用户确认的关口（硬规则 8、11 和 §7），停下来等用户，不自己跳过，也不替用户写确认。

## 7. 复核检查点

执行 Agent 到达下列节点时，必须**停下来提醒用户**。由用户请另一个模型（与执行者不同）做只读复核。复核者对照本文件的硬规则，检查期间的 PR 列表、巨型文件行数变化和任务卡状态，输出“通过”或“整改清单”。复核结论由 Agent 写进对应卡片：`复核：YYYY-MM-DD 模型名 通过 / 整改 N 项`。缺这一行就不能继续。

1. 每层结束、修改“当前层”之前。
2. 每次用户复验收之前：核对 Agent 预跑证据是否来自真实入口。
3. 架构深化的每个候选完成后：核对行为是否不变。

历史欠账：T0.2 分类、L1 拆分（36 个 PR）和 L3 成本优化（#174～#178）都没有独立复核记录。这些在 L3 的复验收之前补做。

## 8. 与原设计稿对照

设计依据是 [DeepSeek 原设计稿](references/super-agent-design-original.txt)和[固定版本原型](../vendor/deepseek/README.md)（逐章笔记见[对照笔记](references/super-agent-design-exploration.md)）。原稿第 8 节明确说，这套系统之所以能以较低复杂度运作，靠的是一系列工程和场景简化。本路线沿用这个原则：先用最少的机制做稳核心，原稿没有要求的机制默认关闭。

| 原稿章节 | 核心思想 | 本路线的安排 | 在 10 步清单中的体现 |
|---|---|---|---|
| §2.1 Router 层 | 常驻、只协调不执行、轻量模型、积压事件合批 | 核心（L2）：`ResidentRouter` 只暴露协调工具，不给执行工具 | 步骤 1、3、5 |
| §2.2 Worker 层 | 上下文隔离、完整工具、不直接对人说话，经 Router 汇报 | 核心（L2）：`agy-cli` 执行池；结果统一回原窗 | 步骤 2、6、10 |
| §3.1 两级过滤 | 先用确定性程序筛，再交模型判断 | 核心：Hook 分流（程序）加 Router 判断（模型）；外部事件源的过滤归 C 暂缓 | 步骤 3 |
| §3.2 订阅与直通 | 已有归属的后续事件由程序直达 Worker，不经 Router | 核心：已归属的追加、答复、暂停、恢复走零模型 Fast Path；外部 Thread 订阅归 C 暂缓 | 步骤 4、6、7、9 |
| §3.3 Inline & Spill、链式召回 | 上下文当缓存管理：摘要内联，全文按引用读取 | 核心，保持现状：紧凑摘要加 `sa_read` 分页；跨月记忆（`decision-memory`）归 C 暂缓 | 步骤 5 |
| §3.4 提前行动 | 后台静默试修，有价值才交付 | 暂缓（未实现），L6 以后按需 | — |
| §4.1 全双工 | 异步 `start`/`stop`，后台运行时前台照常响应 | 核心 | 步骤 1、2、3、10 |
| §4.2 多信道 | 即时信道简短结论（原稿实测：单次不超过 100 词），异步信道结构化交付 | 核心：原窗回执简短；PR 交付归 C 暂缓；面板冻结 | 步骤 10 |
| §5 计算、状态、环境分离 | 状态持久化，与计算分离；端侧环境留在原地 | 本机部分为核心：SQLite 持久化加重启续办；云端和跨机不做 | 步骤 8 |
| §6 Watchdog | 主系统外部的控制回路，监控存活和任务进展 | 核心只保留确定性部分（静默探测、重启对账）；自动暂停和语义诊断归 C 暂缓，L6 以后接回 | 步骤 7、8 |
| §7 初步实验 | 消融实验与 Router 批处理压测 | 基准脚本保持冻结；L3 补跑一次轻量本机真实模型 Token/耗时 A/B 对比以定位缺陷 | — |
| §8.2 中途介入 | 用户随时介入、接管后台任务 | 核心只做暂停、恢复、答复；跨窗和跨池接管放到 L4/L5 以后 | 步骤 6、7、9 |
| §8.1、§8.3 | Router 水平扩展、长程记忆、A2A | 不做 | — |
| §8.4 安全与凭据 | 不可信输入隔离，凭据不进模型上下文 | 基础设施，保留现有护栏（`workspace-guard`、`privacy-guard`、`hooks/admin-isolation`） | — |

**原稿与原型里都没有、本项目自行新增的机制**：三级模型证明、6 级投递证据、金丝雀发布门禁、形式化不变量、硬预算、宿主 Seatbelt。T0.2 测绘时逐一标出来源，默认归 C 暂缓或 F 冻结；要保留开启，必须说明对应哪个已复现的真实故障。
