# L0 冻结、测绘与开关

目标：不改变 AGY App 主线行为，先把“哪些代码属于什么”测清楚，再用统一开关关闭暂缓功能和后置入口，为 L1 拆分打底。

规则见[开发路线](../ROADMAP.md)。

## T0.1 清理旧计划

Status: done

- 旧的分层计划和工单（原 `.scratch/sa-end-to-end/`）已移入本机隔离区，不再生效。
- 原《本机可靠性方案》已并入[开发路线](../ROADMAP.md)的目标和 10 步验收清单。
- `AGENTS.md` 新增硬规则：动手前必须先读开发路线。

## T0.2 测绘巨型文件与模块接线

Status: todo

**只读任务，不改代码。** 产出 `docs/roadmap/module-map.md`（新建）。内容如下：

1. **巨型文件职责簇表**：`src/domain.ts`、`src/http-mcp.ts`、`src/cli.ts` 各一张表。
   - 列：职责簇名称（使用 [GLOSSARY.md](../../GLOSSARY.md) 中的术语）｜行号范围｜约行数｜主要方法｜分类（A/D/F/B/C，定义见[开发路线 §4](../ROADMAP.md#4-模块分类)）｜来源（上游原型 `vendor/deepseek/core` 或上游仓库对应文件／原稿章节／本项目新增，对照[开发路线 §8](../ROADMAP.md#8-与原设计稿对照)）｜建议拆出的目标文件｜耦合风险（共享哪些私有状态、被哪些簇调用）。
   - 每张表之后写：按分类汇总的行数；建议的拆分顺序（先拆耦合低、行数多的簇），每步预计移动多少行；疑似重复逻辑或死代码（带行号）。
2. **AGY App 主线调用链**：从 AGY App 输入一句话开始，经 Hook（`src/hooks/`、`hooks-config.ts`）→ `/router/turn` → `ResidentRouter` → `sa_submit` → `AssignmentSupervisor` → `AgyCliAdapter` → `/mcp/worker` 回报 → 完工门禁 → `Outbox` → `/router/push-claim` 或下次发话补收。逐跳写出“文件:函数:行号”。暂停、恢复、追问、`Attention` 答复和重启对账也各写一条链。链路上调用到的 C 类和 B 类模块单独标出，并注明“硬依赖”或“可旁路”。
3. **模块接线清单**：`src/` 下每个模块一行。
   - 列：文件｜行数｜功能｜在哪里启动（daemon 启动、定时器、CLI 子命令、MCP 工具、HTTP 路由、Hook）｜是否已有开关（字段名和默认值）｜来源（同上）｜分类。
4. **关闭方案**：关闭 B 类和 C 类时，最少需要在哪些接线点加判断（文件:行号）；关闭后哪些现有测试会受影响（`verification/` 下的文件名）。
5. **定稿分类**：根据测绘结果修正[开发路线 §4](../ROADMAP.md#4-模块分类)的分类表。改动处在 PR 描述中逐条列出，**交用户确认后**再进入 T0.3。

验收：`module-map.md` 中每个行号区间都能对上当前 `main`；`npm run check` 和 `node --import tsx --test verification/repo-invariants.test.ts` 通过。

## T0.3 加 `features` 开关并关闭暂缓功能

Status: todo（依赖：T0.2 分类经用户确认）

1. 在 `src/settings.ts` 中新增顶层字段 `features`，并加入 `ALLOWED_TOP_LEVEL_KEYS` 白名单。每个 B/C 类功能一个布尔键，默认值为 `false`。键名示例：`codexSurface`、`agyCliSurface`、`watchdogSemantic`、`watchdogAutoStop`、`canaryGate`、`decisionMemory`、`sourcePolling`、`forgeDelivery`、`rexObserver`、`modelProofGate`、`hardBudget`。最终以 T0.2 定稿为准。
2. 只在 T0.2 列出的**接线点**加判断：关闭时不启动定时器，不注册 MCP 工具、HTTP 路由和 CLI 子命令（调用时返回明确提示“功能已关闭，见 docs/ROADMAP.md”），Hook 不路由到已关闭的入口。**不删除任何模块代码。**
3. 已关闭功能的现有测试保留，在测试的配置中显式打开对应开关，确保回归仍然覆盖这些代码。
4. `super-agent doctor` 输出当前 `features` 状态。
5. 同步文档：[实现与验收状态](../IMPLEMENTATION-STATUS.md)中，已关闭的项目把状态改为“已关闭（开关 `features.xxx`）”；[用户操作手册](../USER-GUIDE.md)补充开关说明。

验收：

- `npm run check && npm run verify` 全绿。
- 默认配置下运行 `super-agent doctor`，能看到 B/C 类开关全部为 `false`。
- 执行 `.agents/skills/verify-super-agent/scripts/run-scenario.mjs` 的 `--scenario 01`、`02`、`08`，确认 AGY App 主线不受影响。
- 本卡改动了 Hook，所以按 `AGENTS.md` 要求加跑 `--scenario 03` 和 `--scenario 04 --live-hosts`。
- 打开任一开关后，对应功能恢复，相关测试通过。

## T0.4 收紧巨型文件棘轮

Status: todo

1. 在 `scripts/lint-guard.mjs` 中，把 `SRC_FILE_LINE_ALLOWLIST` 每一项的上限下调为当前实际行数。
2. 在 `.githooks/` 的提交前检查中加一条：与 `origin/main` 的版本对比，`SRC_FILE_LINE_ALLOWLIST` 中任一数值上调即失败。

验收：故意把任一上限调高 1 行，提交被拒绝；恢复后提交通过；`npm run check` 通过。

## 遗留

（发现但不属于本层的问题记在这里，一行一条。）
