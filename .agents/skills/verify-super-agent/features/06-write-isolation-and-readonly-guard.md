# 06 Write Isolation and Readonly Guard

Git 仓库上的全部写工单一律在隔离 `git worktree` 中执行，禁止直写 Coordinator 自身仓库主目录；只读工单在结单时自动检测主目录是否出现非预期变更。

## Sub-features
- `write-force-worktree`: Git 仓库写单即使传入 `isolateWorktree: false` 仍强制分配 `worktrees/` 隔离工作树
- `write-self-deny`: 目标仓库为 Super Agent 自身时显式 `isolateWorktree: false` 直接抛错拒绝
- `readonly-dirty-guard`: `live_read` 工单运行期间若主目录出现新增脏文件或 HEAD 变化，结单转入 `needs_reconcile`

## How to get to it (user POV)
- 用户或 Router 提交 `mode: write` 工单（含试图关闭隔离的参数）
- 用户提交 `mode: live_read` 分析工单后观察 `sa_status` 的 `workspace` 与结单状态

## Driving it with verify-feature.ts
Preconditions:
- 隔离临时 Git 仓库与 `WorkspaceManager` 已就绪

- **运行驱动.** 执行 `node --import tsx .agents/skills/verify-super-agent/scripts/verify-feature.ts --feature 06-write-isolation-and-readonly-guard --evidence-dir .gemini/tmp/verify-evidence`
- **断言结果.** 检查 `06-write-isolation-and-readonly-guard.json` 中 `selfRepoDirectWriteDenied: true`、`forcedWorktreeIsolation: true` 与 `readonlyMainMutationStatus: "needs_reconcile"`

## Gotchas
- 只有非 Git 普通目录上的写单才保留原目录执行语义。
- 只读工单启动前已存在的脏文件被记录在 `readonly_baseline` 中，不会引起误报。
