# L3 稳定使用

目标：在真实模型对照中量化 **AGY App + Super Agent** 相对于原生单会话的 Token 与耗时权衡、暴露成本与效率缺陷，并在日常真实使用 3 天内把阻断问题逐项修净。

前置条件：L2 全部完成（已于 `2026-12-29` 在 `63a4a7f` 通过 T2.3 用户亲手 10 步验收）。规则见[开发路线](../ROADMAP.md)。

## T3.1 本机 Token 与耗时 A/B 实测对比（Super Agent vs 原生单会话）

Status: done

- **基线与公平性**：版本 `934cdc9`（`2026-12-29`），两个全新独立 Git 仓初始提交完全一致（均仅含 6 行 `orders.csv`，`red:50, blue:50, green:5, total:105`），生产 `state.sqlite` 核验零改动（`officialDbUntouched: true`）。原始证据留存于 `.gemini/tmp/l3-t3-1-token-ab/ab-evidence.json`（不入库）。
- **同一组 4 条提示词**：
  1. `统计 orders.csv 各颜色数量和 amount 合计，只读不要修改任何文件`
  2. `写一个汇总脚本 summarize.mjs（输出 JSON，按颜色统计数量和金额，包含 total 字段）并写 Node 内置测试 summarize.test.mjs，运行测试通过后提交到本地 git`
  3. `CSV 是什么缩写？用两句话说明它和 JSON 的主要区别`
  4. `在 summarize.mjs 里给输出再加一个 averageAmount 字段（保留两位小数），补充对应测试并重新跑通后提交`
- **双臂配置**：
  - **Arm A（原生单会话 / 不用 Super Agent）**：确认 `agy-cli` 为 `passthrough`，单个连续 `agy -p --output-format json --model gemini-4-neon-high` 会话（`8da72a7e-...`，第 2–4 轮传 `--conversation` 续聊）顺序执行；
  - **Arm B（Super Agent 双层架构）**：隔离 `CoordinatorServer`（复用 `~/.config/super-agent/settings.json` 分级模型配置，15 项 B/C `features.*` 全为 `false`），经真实 `bin/auto-route-hook.mjs` 发送 4 条提示词，实测 `Router` 使用 `gemini-helium-low`、`T-01`（只读）确认运行 `gemini-helium-high`、`T-02`（写入隔离 worktree）确认运行 `gemini-4-neon-high`。

### 核心对比表

| 指标 | Arm A 原生单会话 | Arm B Super Agent | 变化（B vs A） |
|---|---:|---:|---:|
| 前台累计等待（用户可继续输入） | `157.9s` | `21.8s` | **-86.18%**（快 7.24 倍） |
| 端到端总耗时（4 题全完工） | `157.9s` | `126.0s` | **-20.24%** |
| 总 Token（含缓存读取） | `412,303` | `297,037` | **-27.96%** |
| 有效非缓存 Token（非缓存输入 + 输出） | `65,203` | `114,084` | **+74.97%** |
| 非缓存输入 Token | `56,308` | `103,958` | **+84.62%** |
| 缓存读取 Token | `347,100` | `182,953` | **-47.29%** |
| 输出 Token | `8,895` | `10,126` | **+13.84%** |
| 输入缓存命中率 | `86.04%` | `63.77%` | **-22.27 pct** |
| 高价档 `gemini-4-neon-high` 总 Token | `412,303` | `127,641` | **-69.04%** |
| 高价档 `gemini-4-neon-high` 有效 Token | `65,203` | `50,231` | **-22.96%** |
| 产物核验 | `ab47960`，6/6 PASS | `36c0812`，5/5 PASS | 均输出 `total: 105` 与 `averageAmount: 17.5`，工作区干净 |

> 口径说明：Arm B 为 4 轮严格口径，`T-01` 回执已于第 4 轮消费，`T-02` 回执停在隔离 `outbox` `pending` 待空闲推送或下轮补收（隔离环境无 GUI 语言服务器）。Arm B 分项 Token：`Router`（`gemini-helium-low`）总 `126,980`（有效 `33,161`，缓存 `74.67%`，占 Arm B 总量 `42.75%` / 有效 `29.07%`）；`T-01`（`gemini-helium-high`，`14.2s`）总 `42,416`（有效 `30,692`，缓存 `28.47%`）；`T-02`（`gemini-4-neon-high`，`106.2s`）总 `127,641`（有效 `50,231`，缓存 `64.46%`）。

### 结论与启示

- **优势明确**：前台响应延迟压降 **86.18%**（`p1` `8.6s` / `p2` `6.7s` / `p3` `2.3s` / `p4` `4.2s`，全程不阻塞对话），总耗时快 **20.24%**；依靠模型分级与独立短上下文，总 Token 降低 **27.96%**，高价档 `gemini-4-neon-high` 总 Token 降低 **69.04%**、有效 Token 降低 **22.96%**。
- **核心短板**：本次有效非缓存 Token 高出 **74.97%**（多开 3 个冷启动会话且缓存命中率仅 `63.77%` vs `86.04%`）。**对真实账单影响最大的是非缓存输入**（若平台对缓存读取大幅打折，本次 4 题短流程下 Arm B 的实际计费未必更低，优势主要体现在**并发响应速度、高价模型卸载与长会话隔离**）。

## T3.2 3 天日常真实使用观察与问题记录

Status: todo

- 开启 `agy-app` 的 `auto-route` 日常真实使用 3 天，按现象、工单号与版本记录阻断、误路由、卡顿、回执异常或成本偏高问题。

## T3.3 日常与成本缺陷逐项修复

Status: todo

- 对 T3.1 与 T3.2 暴露的问题按先复现（红灯）后修复（绿灯）逐项开子卡 `T3.3.n` 修复，一张子卡对应一个 PR。

### T3.3.1 短小只读任务独立冷启动导致有效 Token 偏高

Status: done

- **实测依据与根因（经真实 `agy acp 1.6.5` + `gemini-helium-high` 探针确认）**：`AgyCliAdapter` 启动 `live_read` Worker 时均使用默认 `agy acp` 参数（未传 `--include-default-customizations=false` 与 `--agent`），冷启动即载入完整内置提示词与 25+ 内置工具声明（含已被 `workspace-guard.ts` 硬拒的 `write_file`、`edit_file`、`invoke_subagent`、`swarm`、`run_workflow` 等），导致裸冷启动 Step 1 非缓存输入高达 `12,987` tokens（T3.1 `T-01` 总 `42,416` / 非缓存输入 `29,454` / 有效 `30,692`），叠加冗长通用写单提示词。
- **三方向实测对比**：
  1. **选定 — 专用只读瘦身 Agent + 精简 `live_read` 提示词**（零架构变更，保持严格双层与单工单隔离）：Step 1 输入 `12,987 → 5,557`（**-57.2%**），总 Token `43,218 → 19,332`（**-55.3%**），有效 Token `19,987 → 12,240`（**-38.8%**）；保留 `search_web` 仅增 Step 1 `+76` tokens。
  2. **放弃 — 复用暖只读 Worker 会话池**：同瘦身会话第 2 轮非缓存输入仅多省 `~3.7k`（`10,692 → 7,022`），但总 Token 反增（`18,380 → 21,708`）、耗时反增（`7.7s → 11.2s`），且破坏单工单隔离、per-ticket Bearer Token 绑定与只读并发。
  3. **放弃 — Router 直读工作区文件**：违反原设计稿 §2.1 / §7.1 与路线 §8（`ResidentRouter` 禁止持有文件/执行工具，避免阻塞前台）。
- **修复**：
  1. [agy-cli-helpers.ts](../../src/adapters/agy-cli-helpers.ts)（`336` 行）：新增 `AGY_READONLY_WORKER_AGENT_NAME`、`SLIM_WORKER_AGENT_UNSUPPORTED_PATTERN`、`ensureIsolatedAgyReadOnlyWorkerAgent`（幂等落盘 `0o600` `agent.md`，`tools: [read_file, run_command, search_web]`、`mainAgent: true`）与 `resolveAgyWorkerSpawnArgs`（仅对 `live_read` 且 `allowSubagents !== true` 追加 `--include-default-customizations=false --agent super-agent-readonly-worker`）；精简 `buildAgyCliWorkerPrompt` 的 `live_read` 分支并完整保留安全护栏与 `无需先读 schema` / `已按用户要求显式授权子代理` 锚点。`WORKER_TOOLS` 保持 4 工具契约不变。
  2. [agy-cli.ts](../../src/adapters/agy-cli.ts)（`918` 行，低于 `937` 上限）：`spawnManagedChild` 统一走 `resolveAgyWorkerSpawnArgs`，`resumeSession` 透传 `allowSubagents`，遇旧版 `unknown flag` / `unknown agent` 自动降级并记住降级状态。
- **验证与实测改善（同组 4 条提示词，隔离目录与端口，`officialDbUntouched: true`，`testExitCode: 0`）**：
  - `T-01`（`gemini-helium-high`）总 Token：`42,416` → `28,588` → **`13,234`**（较 T3.1 **-68.80%**，较 T3.3.2 **-53.71%**）；
  - `T-01` 非缓存输入：`29,454` → `16,139` → **`8,238`**（较 T3.1 **-72.03%**，已远低于原生单会话第 1 轮 `25,066`）；
  - `T-01` 有效非缓存 Token：`30,692` → `17,502` → **`9,418`**（较 T3.1 **-69.31%**，缓存 `31.66%`）；
  - Arm B 总计：总 Token `297,037` → `178,516` → **`161,723`**（较 T3.1 **-45.55%**、较 Arm A `412,303` **-60.78%**），有效 Token `114,084` → `87,418` → **`85,361`**（较 T3.1 **-25.18%**），端到端耗时 `126.0s` → `84.2s` → **`80.1s`**（较 Arm A `157.9s` **-49.28%**），前台等待 **`21.2s`**（较 Arm A **-86.57%**）；
  - 新增 [readonly-worker-coldstart.test.ts](../../verification/readonly-worker-coldstart.test.ts)（注册于 [e2e.ts](../../verification/e2e.ts)，先红 1/4 后绿 4/4），定向回归 18/18、`npm run check` 与棘轮校验全过，全量 `npm run verify:isolated` **500/500 PASS**，`--scenario 03` 与 `--scenario 04 --live-hosts` 均 PASS（`ptyErrors: 0`）。

### T3.3.2 Router 自身开销占 Arm B 总 Token 42.75%

Status: done

- **实测依据**：T3.1 中 `gemini-helium-low` Router 4 轮累计消耗总 Token `126,980`（平均 `31,745`/轮）、有效 Token `33,161`（平均 `8,290`/轮），占 Arm B 总 Token `42.75%` / 有效 Token `29.07%`。
- **根因定位（经真实 `agy acp 1.6.5` 探针确认）**：
  1. 启动 `agy acp` 未指定零内置工具自定义 Agent，裸会话首轮输入高达 `11,678` tokens；
  2. 常驻会话第 2..35 轮每次重复注入全部 `3,103` 字符静态规则与未启用功能碎片；
  3. Resident Router `tools/list` 仍暴露已禁调 `sa_policy` / 无 GUI `sa_open_panel`（含 UI `_meta`）与服务端信封覆盖字段（`8,249` 字符），且控制工具 `content[0].text` 返回全量 50 字段工单 JSON；
  4. 纯进度/状态查询未走零模型 Fast Path。
- **修复**：
  1. [agy-router-driver.ts](../../src/adapters/agy-router-driver.ts)（`565` 行）：幂等落盘 `<isolatedGeminiDir>/config/agents/super-agent-router/agent.md`（`tools: []`、`mainAgent: true`）并传 `--include-default-customizations=false --agent super-agent-router`；遇旧版 `unknown flag` / `unknown agent` 自动降级无瘦身参数重试。
  2. [helpers.ts](../../src/router/helpers.ts)（`377` 行）& [host-session.ts](../../src/router/host-session.ts)（`252` 行）：首轮及轮转/崩溃恢复首轮下发完整静态规则并按关闭开关裁剪 `sa_memory` / `sa_takeover` / `codex-cli` 碎片；同活会话续轮保留防污染前缀与动态信封/紧凑快照，不再重复全量规则。
  3. [tool-schemas.ts](../../src/http/tool-schemas.ts)（`488` 行）、[router-mcp-transport.ts](../../src/http/router-mcp-transport.ts)（`370` 行）、[protocol.ts](../../src/http/protocol.ts)（`368` 行）、[router-tools-query.ts](../../src/http/router-tools-query.ts)（`372` 行）、[router-tools-control.ts](../../src/http/router-tools-control.ts)（`436` 行）：新增 `buildResidentRouterTools` 仅对常驻 Router 剔除 `sa_policy` / `sa_open_panel`、`_meta`、`annotations` 与冗余字段（外部 MCP 契约不变）；Resident `tools/call` `content[0].text` 统一走 `slimTicketForResidentRouter` + `slimDispatchForResidentRouter`（`structuredContent` 保持完整）。
  4. [types.ts](../../src/router/types.ts)（`276` 行）& [fast-path.ts](../../src/router/fast-path.ts)（`396` 行）：抽取 `FastPathKind` 并新增 `isPureStatusQuery` / `formatFastStatusReply`（严格多意图/排障反例黑名单，回复零 `T-` 编号）。
- **验证与实测改善（同组 4 条提示词，隔离目录与端口，`officialDbUntouched: true`）**：
  - Router 总 Token：`126,980` → **`43,253`**（**-65.94%**），占 Arm B 总量从 `42.75%` 降至 **`24.23%`**；
  - Router 有效非缓存 Token：`33,161` → **`24,429`**（**-26.33%**），非缓存输入 `31,831` → **`23,192`**（**-27.14%**），占 Arm B 有效总量从 `29.07%` 降至 **`27.95%`**；
  - 第 5 轮追加纯进度查询「两项任务进度怎么样」：**`77ms`** 零模型 Fast Path 直返且不含 `T-` 编号；
  - 新增 [router-token-efficiency.test.ts](../../verification/router-token-efficiency.test.ts)（先红 0/4 后绿 4/4），`npm run check`、棘轮与 `repo-invariants` 10/10 全过，全量 `npm run verify:isolated` **496/496 PASS**，`--scenario 03` 与 `--scenario 04 --live-hosts` 均 PASS（`ptyErrors: 0`）。
  - 备注：Router 单步前缀缩短后缓存命中率由 `74.67%` 变为 `44.80%`（小前缀可能低于隐式缓存最小阈值），后续评估 `T3.3.1` 时一并权衡。

### T3.3.3 运行中追加触发硬中断导致写单重算与缓存下降

Status: done

- **上游协议约束与受控探针实测（真实 `agy acp 1.6.5` + `gemini-4-neon-high`）**：
  - AGY ACP 1.6.5 不提供类似 Codex `turn/steer` 的同轮热注入 RPC，仅支持 `session/cancel`（`interrupt: true`）与轮末无损队列（`interrupt: false`）。
  - 同题受控探针：`mid-stream` `session/cancel` 导致下轮首步缓存归零（`15,437` 非缓存 / `cached: 0`，总 `145,374` / 有效 `51,527` / 缓存 `67.62%` / `69.2s`）；`clean end_turn` 保留前缀缓存（`3,700` 非缓存 / `cached: 15,981`，总 `130,532` / 有效 `37,854` / 缓存 `75.14%` / `71.3s`）。
- **排查并修复的两处阻断 `interrupt: false` 落地的真实缺陷**：
  1. [dispatch-tick.ts](../../src/domain/dispatch-tick.ts)（`410` 行）、[domain.ts](../../src/domain.ts)（`2957` 行，低于 `2959` 上限）& [assignment-supervisor.ts](../../src/assignment-supervisor.ts)（`777` 行）：`deferredInputUntilMs` 15 秒退避在 `idle` 事件到来时未清除，且若 `idle` 到达时前一次 `probeQuiescenceOnce` 仍在 `delivering` 中会漏投。新增 `clearDeferKey` 在 `idle` 时清退避并在 `delivering` 结束后立即重读重投。
  2. [worker-mcp.ts](../../src/http/worker-mcp.ts)（`209` 行）：Turn 1 结束调用 `sa_worker_report(v1)` 被 `requirementsVersion` 门禁记为 `stale` 后缺少让轮指引。仅在 `content[0].text` 补充 `staleReport: true` 与 `nextAction` 指示 Worker 立即结束当前轮且不重试，保持 `structuredContent` 与 `requirementsVersion` 验收不变量不变。
  3. [helpers.ts](../../src/router/helpers.ts)（`377` 行）& [tool-schemas.ts](../../src/http/tool-schemas.ts)（`488` 行）：基于全链路对照实测收敛路由指引（仅对后续附加检查或明确不打断的追加传 `interrupt: false` 保活缓存；纠偏改方向与早期同产物需求调整保持默认 `interrupt: true`）。
- **全链路隔离 Arm B 实测对比（`.gemini/tmp/l3-t3-3-3-ab/arm-b-after-t333.json` vs `T3.3.1` `interrupt: true` 基线，`officialDbUntouched: true`、`testExitCode: 0`）**：
  - 机制与边界缓存全部达标：Turn 1 收到 `staleReport` 后 1 步让轮（`step=21 tools=[]`，零重试），`v2` 在 `idle` 零延迟投递（`step=22`），Turn 2 首步命中 **`91.08%` 缓存**（`21,176` cached / `2,073` non-cached vs T3.3.1 `0` / `18,888`，单步省 `16,815` 非缓存输入）；`T-02` 整单缓存命中率 **`57.51% → 82.96%`**（`+25.45 pct`），Arm B 整体缓存命中率 **`49.63% → 77.03%`**（`+27.40 pct`），工作树两笔原子提交无损合入 `main`。
  - 权衡结论：对于在任务启动早期（`p2` 后约 10s）就调整同一产物结构的追加，强制 `interrupt: false` 会让 Turn 1 跑完首轮写/测/提交后再在 Turn 2 重复改/测/提交（13 步 vs 6 步），导致 `T-02` 总量（`105,988 → 277,935`）、有效 Token（`48,240 → 55,998`）与端到端耗时（`80.1s → 125.0s`）反增（但仍低于原生 `Arm A` 总 `412,303` / `157.9s`）。故最终策略定稿为**保留无损轮末投递与 `staleReport` 让轮修复，按场景区分 `interrupt: false` 与默认 `interrupt: true`**。
  - 验证：新增 [non-interrupt-follow-delivery.test.ts](../../verification/non-interrupt-follow-delivery.test.ts)（注册于 [e2e.ts](../../verification/e2e.ts)，先红 0/4 后绿 4/4），`npm run check`、棘轮校验、`repo-invariants` 10/10 全过。

### T3.3.4 观测缺口：保留 `thinking_tokens` 并补齐按工作区切片的 Router Token

Status: done

- **根因核实**：
  1. `sa_status tickets[]` 实际已透出 `confirmedModel` / `requestedModel` / `selectedModel` / `resolvedModelId` / `modelConfirmed`（T3.1 临时脚本此前误读 `t.model`）；
  2. 真实缺陷一：[agy-cli-protocol.ts](../../src/adapters/agy-cli-protocol.ts) 未提取 `session/prompt` 返回体顶层 `_meta.antigravity.turnUsage`，且 [domain.ts](../../src/domain.ts) `recordTokenUsage` 直接以无 `thinking_tokens` 字段的转录轮询快照（`reasoningOutputTokens: 0`）覆写清零协议上报值；
  3. 真实缺陷二：`sa_status` 的 `routerSelfTokenUsage` 仅给历史全局累计值，缺少按工作区隔离切片。
- **修复**：新增 [token-usage-accounting.ts](../../src/token-usage-accounting.ts) 提供 `mergeMonotonicTokenUsage`、`extractAgyProtocolUsageCandidate` 及按工作区持久化的 `recordRouterScopedTokenUsage` / `readRouterWorkspaceTokenUsage` / `listRouterWorkspaceTokenUsages`；接线 [domain.ts](../../src/domain.ts)（维持 `2959` 行）、[agy-cli-protocol.ts](../../src/adapters/agy-cli-protocol.ts)（降至 `591` 行）、[resident-router.ts](../../src/resident-router.ts)（降至 `928` 行）与 [panel-data.ts](../../src/http/panel-data.ts)（返回 `workspaceRouterTokenUsage` 与严格按目录隔离的 `routerTokenUsageByWorkspace`）。
- **验证**：新增 [token-observability.test.ts](../../verification/token-observability.test.ts)（脱敏真实 AGY CLI 1.6.4 转录夹具 `agy-1.6.4-no-thinking-tokens.jsonl`），先红后绿覆盖顶层 `thinking_tokens` 保活、单调防回退、`confirmedModel` 回归及跨工作区隔离/重启持久化；同时完成全量 `npm run verify:isolated` 与 `--scenario 03` / `--scenario 04 --live-hosts` 真实宿主门禁。

### T3.3.5 `write` / `exclusive_exec` Worker 冷启动瘦身与写单提示词精简

Status: done

- **实测依据与根因（真实 `agy acp 1.6.5` + `gemini-4-neon-high` 探针）**：`T3.3.1` 仅瘦身 `live_read` Worker，写单/独占执行 Worker 仍载入完整 15 个内置工具（含禁用的 `swarm`、`run_workflow`、`invoke_subagent`、`define_subagent`、`manage_subagents`、`send_message`、`ask_question`、`schedule`、`update_steps`）与默认内置 customizations，探针 Step 1 非缓存输入达 `12,283` tokens（`T3.3.1` Arm B `T-02` 实际 `13,404`）。实测传入 `--include-default-customizations=false --agent super-agent-write-worker`（精确 6 工具）后，Step 1 非缓存输入降至 `6,286`（**-48.8%**），且完整保留工作区 `AGENTS.md` 与 `.agents/skills/` 自动发现。
- **修复**：
  1. [agy-cli-helpers.ts](../../src/adapters/agy-cli-helpers.ts)（`361` 行，低于 `600` 上限）：新增 `AGY_WRITE_WORKER_AGENT_NAME`、`AGY_WRITE_WORKER_AGENT_CONTENT`（精确 6 工具：`read_file`、`write_file`、`edit_file`、`run_command`、`manage_task`、`search_web`，`mainAgent: true`）与幂等落盘助手 `ensureIsolatedAgyWorkerAgentFile` / `ensureIsolatedAgyWriteWorkerAgent`（目录 `0o700`、文件 `0o600`）；`resolveAgyWorkerSpawnArgs` 对 `write` / `exclusive_exec` 启用写单瘦身 Agent，`live_read` 保持只读瘦身 Agent，并对 `allowSubagents === true` 与 Orchestrator 模型（保护 `exit_plan_mode` 协议）豁免瘦身；精简 `buildAgyCliWorkerPrompt` 的 `write` 分支并保留全部护栏锚点与 `roPrompt.length < writePrompt.length`。
  2. [agy-cli.ts](../../src/adapters/agy-cli.ts)（`920` 行，低于 `937` 上限）：将降级标志统一为 `disableSlimWorkerAgentFlags`，`spawnManagedChild` 透传 `isOrchestratorModel` 并在遇旧版 `unknown flag` / `unknown agent` 时自动降级并记忆到后续 `write` 与 `live_read`。
- **全链路隔离 Arm B 实测对比（`.gemini/tmp/l3-t3-3-5-ab/arm-b-after-t335.json`，`officialDbUntouched: true`、`allSettled: true`、`testExitCode: 0`、`writeAgentFileExists: true`）**：
  - **有效非缓存 Token 首次低于原生单会话**：Arm B 总有效 **`62,141`** vs Arm A 原生 `65,203`（**-4.70%**，较 `T3.3.1` `85,361` **-27.20%**、较 `T3.1` `114,084` **-45.53%**）；非缓存输入 **`53,794`** vs Arm A `56,308`（**-4.46%**）；总 Token **`155,715`**（较 Arm A `412,303` **-62.23%**、较 `T3.1` `297,037` **-47.58%**）；整体缓存命中率 **`63.50%`**。
  - **写单 `T-02`（`gemini-4-neon-high`）**：Step 1 冷启动非缓存输入 **`13,404 → 7,114`**（**-46.93%**，纯结构性收益）；整单总 Token **`104,006`**（较 Arm A **-74.77%**）、有效 Token **`32,789`**（较 Arm A **-49.71%**、较 `T3.3.1` `48,240` **-32.03%**）、缓存命中率 **`72.83%`**（vs `T3.3.1` `57.51%`）。
  - **延迟与分项**：前台等待 **`20.9s`**（较 Arm A `157.9s` **-86.75%**），端到端 **`91.9s`**（较 Arm A **-41.81%**），第 5 轮纯进度查询 **`81ms`** 零模型 Fast Path 直返；`Router` `38,618 / 20,065`（缓存 `49.51%`），`T-01` `13,091 / 9,287`（缓存 `31.41%`）。
  - **口径说明**：本次 `T-02` 执行 9 步（`T3.3.1` 为 6 步），且 `session/cancel` 发生时机更早（`step 3` 读完文件后、`write_file` 前，续轮命中 `5,652` 缓存；而 `T3.3.1` 在 `4,210`-token `write_file` 后被中断并触发缓存归零 `18,888 / 0`），因此整单 `-32.03%` 有效 Token 降幅同时包含 **Step 1 瘦身与小前缀（纯结构性省 `~6.3k`/首步）** 与中断时机差异；若排除中断重置缓存，瘦身本身仍稳定压低冷启动与每步基础前缀开销。
- **验证与门禁**：新增 [write-worker-coldstart.test.ts](../../verification/write-worker-coldstart.test.ts)（注册于 [e2e.ts](../../verification/e2e.ts)，先红 0/4 后绿 4/4）并同步更新 [readonly-worker-coldstart.test.ts](../../verification/readonly-worker-coldstart.test.ts)；定向回归 `56/56 PASS`，`npm run check`、`repo-invariants` `10/10 PASS`；全量 `npm run verify:isolated` **`508/508 PASS`**（`fail: 0`、`cancelled: 0`、`skipped: 0`、`376.7s`）；`--scenario 03` 与 `--scenario 04 --live-hosts` 均 **PASS**（AGY/Codex 4 会话 `ptyErrors: 0`，AGY 写单 `40.4k` 总 / `17.4k` 有效 / 缓存 `59%`）。

## T3.4 L3 退出确认

Status: todo

- T3.1 对比报告完成且 3 天内无阻断问题后，由用户确认关闭 L3，再切入 L4（接回 AGY CLI）。

## 遗留

- 无。
