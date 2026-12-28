# L0 冻结、测绘与开关

目标：不改变 AGY App 主线行为，先把“哪些代码属于什么”测清楚，再用统一开关关闭暂缓功能和后置入口，为 L1 拆分打底。

规则见[开发路线](../ROADMAP.md)。

## T0.1 清理旧计划

Status: done

- 旧的分层计划和工单（原 `.scratch/sa-end-to-end/`）已移入本机隔离区，不再生效。
- 原《本机可靠性方案》已并入[开发路线](../ROADMAP.md)的目标和 10 步验收清单。
- `AGENTS.md` 新增硬规则：动手前必须先读开发路线。

## T0.2 测绘巨型文件与模块接线

Status: doing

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

## T0.5 清理干扰上下文的旧内容

Status: doing（第 1 步已完成；第 2、3 步依赖 T0.3）

原则：**代码和测试不删**。代码按开关关闭，测试是 L1 纯搬移拆分时唯一的安全网。要清理的是会让 Agent 误以为“这就是现状”的旧副本和旧描述。

1. **仓库内的本地旧副本**（不纳入版本库，但 `grep -r` 和文件搜索会搜到）：`.gemini/`（约 1.6G、4.1 万个文件）、`.codex/`（约 94M、6872 个文件），里面是旧版本的仓库、文档和测试副本。
   - 先用 `ps` 确认没有正在运行的 Agent 或 Worker 在使用这些目录。
   - 整体移到 macOS 废纸篓（`~/.Trash/super-agent-local-<日期>/`），保持可恢复，不做永久删除。
   - 已完成：2026-12-28 移至 `~/.Trash/super-agent-local-20261228/`。
   - 之后的临时文件仍按 `AGENTS.md` 的规定放在 `.gemini/tmp/<任务>/`，任务结束后清理。
2. **现状文档按开关实况重写**（T0.3 合入后）：
   - [实现与验收状态](../IMPLEMENTATION-STATUS.md)：每项改成“核心（当前层）”“已关闭（`features.xxx`）”“未实现”三类之一，删掉针对已关闭功能的“验证通过”描述。
   - [架构设计说明书](../ARCHITECTURE.md)：正文只写核心主线；已关闭的模块收进末尾的一张“已关闭功能”表，每行写清模块、开关、接回层。
   - [用户操作手册](../USER-GUIDE.md)、[核心不变量与边界](../INVARIANTS-AND-BOUNDARIES.md)、[本机可靠性验收指南](../LOCAL-ACCEPTANCE.md)、[对照笔记](../references/super-agent-design-exploration.md)中的“本项目对照”段落、[GLOSSARY.md](../../GLOSSARY.md)：删去已关闭功能的现行描述，或改为“已关闭”。
   - 目标是让 Agent 读文档时，不会把已关闭的功能当成现行功能去修。
3. **验证技能按开关实况瘦身**（T0.3 合入后）：`.agents/skills/verify-super-agent/`（10 个场景）和 `.agents/skills/verify-formal-super-agent/`（12 项不变量）会被 Agent 自动加载。在技能说明和场景清单中，把只覆盖已关闭功能的场景和不变量标为“已关闭，不跑”。脚本本身保留，`AGENTS.md` 要求的场景 03、04 必须照常可跑。
4. **架构图不在本层重画**。L1 拆分会改变结构，放到 T1.6 层验收时按新结构重画；在此之前，`README.md` 的架构图下方加一行“本图含已关闭功能，以开发路线为准”。

验收：仓库根目录下 `du -sh .gemini .codex` 只剩当前任务的临时目录；`grep -rn` 搜索已关闭模块名时，现状文档里只出现在“已关闭功能”表中；`npm run check` 和 repo-invariants 通过。

## 遗留

（发现但不属于本层的问题记在这里，一行一条。）
