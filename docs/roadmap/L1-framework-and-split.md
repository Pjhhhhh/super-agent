# L1 定框架与拆分

目标：先把工单状态的唯一结论定下来，再按职责拆分三个巨型文件。**本层只做结构调整，不改变行为。**

前置条件：L0 全部完成。规则见[开发路线](../ROADMAP.md)。拆分依据是 L0 产出的 `docs/roadmap/module-map.md`。

## 行数目标

| 文件 | 当前 | L1 结束时 |
|---|---|---|
| `src/domain.ts` | 8423 | ≤ 3000（只保留状态迁移主干和对外门面） |
| `src/http-mcp.ts` | 3853 | ≤ 1000（只保留服务启动与路由表） |
| `src/cli.ts` | 2780 | ≤ 600（只保留参数解析与命令分发） |

拆出的新文件受 `scripts/lint-guard.mjs` 的 `NEW_SRC_FILE_LINE_MAX = 600` 约束，每个都不超过 600 行。

## T1.1 统一工单状态模型

Status: todo

问题：工单的 `completed` 状态曾同时表示“Worker 干完了”和“成果已交付”，面板、报告、回执、CLI 各自推导，导致反复修复（#112、#114、#117）。

1. 在 [ARCHITECTURE.md](../ARCHITECTURE.md) 中用一张状态图写清三个独立维度：
   - **执行状态**：`queued`、`running`、`paused`、`completed` 等；
   - **验收结论**：是否通过完工门禁；
   - **交付状态**：`deliveryStage`。
   同时写明每个维度由哪个函数唯一计算。
2. 核对全部消费方（`panel.ts`、`report.ts`、`receipt-format.ts`、`cli.ts` 的 `status` 命令、`outbox-relay.ts`），确认它们只读服务端投影出的结论，不再自行推导。不符合的改为读投影。
3. 投影字段在 `src/contracts.ts` 中用类型约束；用类型保证后，删除 `verification/repo-invariants.test.ts` 中基于正则的 `completed` 消费端检查。

验收：`grep -rn "status === 'completed'" src` 的每一处都已逐个说明理由，或者已改为读投影；回归全绿。

## T1.2 拆分 `domain.ts`

Status: todo（依赖 T1.1）

- 按 module-map 给出的拆分顺序，**一个职责簇一个 PR**，纯搬移：函数体不改，只调整导入导出。
- 每个 PR 合入后，把 `SRC_FILE_LINE_ALLOWLIST` 中 `src/domain.ts` 的上限下调到实际行数。
- 拆出的模块放在 `src/domain/` 目录，例如 `src/domain/tickets.ts`、`src/domain/attention.ts`、`src/domain/completion-gate.ts`。`domain.ts` 保留 `Domain` 类作为门面，调用新模块。
- B 类和 C 类职责簇一起拆出，放进独立文件，方便以后整体接回。

验收（每个 PR）：`npm run check && npm run verify` 全绿；`git diff --stat` 显示 `domain.ts` 的减少行数约等于新文件的增加行数（允许 ±10% 的导入差异）。

## T1.3 拆分 `http-mcp.ts`

Status: todo

按路由分组拆到 `src/http/`：Router 控制面路由、Worker MCP、管理员路由、面板资源、运维路由。`http-mcp.ts` 只保留服务启动、鉴权中间件和路由表。纯搬移，一组一个 PR。

验收同 T1.2。

## T1.4 拆分 `cli.ts`

Status: todo

按命令分组拆到 `src/cli/`：安装运维、开关与前台、观察读取、工单控制、事件与回调。`cli.ts` 只保留参数解析和分发表。纯搬移，一组一个 PR。

验收同 T1.2。

## T1.5 拆分其余核心大文件

Status: todo（依赖 T1.2～T1.4）

A 类中超过 1000 行的文件也要拆。先按 T0.2 的格式，把这些文件的职责簇补测绘到 `docs/roadmap/module-map.md`，再按簇纯搬移拆分，一个簇一个 PR：

| 文件 | 当前 | L1 结束时 |
|---|---|---|
| `src/workspace-guard.ts` | 2119 | ≤ 1000 |
| `src/resident-router.ts` | 1866 | ≤ 1000 |
| `src/adapters/agy-cli.ts` | 1634 | ≤ 1000 |
| `src/workspace-manager.ts` | 1254 | ≤ 1000 |
| `src/store.ts` | 1174 | ≤ 1000 |

F 类和 B 类大文件（`panel.ts`、`codex-app-server.ts`）处于冻结状态，本层不拆。

验收同 T1.2。

## T1.6 层验收

Status: todo

- T1.2～T1.5 中的所有文件都达到行数目标。
- 完整运行 `npm run verify:isolated`（后台运行，或超时设置 ≥ 1200 秒），记录 `tests`、`pass`、`fail` 汇总。
- 按 `AGENTS.md` 加跑 `run-scenario.mjs --scenario 03` 和 `--scenario 04 --live-hosts`。
- 用户确认后进入 L2。

## 遗留

（发现但不属于本层的问题记在这里，一行一条。）
