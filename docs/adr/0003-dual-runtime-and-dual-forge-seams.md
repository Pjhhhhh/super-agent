# 0003. 通过 Executor 三宿主分池接缝与 Source/Channel 兼容三端对口 Worker 及双托管多仓

本机需要按终端入口一一对口调度不同执行底座（`agy app` → `ConversationService`、`agy cli` → `agy acp`、`codex cli` → `codex app-server`），各端独立维护并发池且互不饿死，同时目标工作区跨越纯本地目录、GitHub（`gh`）与自建 Gitea（`tea` CLI 与 Gitea HTTP 接口）多仓库。我们决定保持 `vendor/deepseek/core/ports.ts` 的 `Executor` 与 `Source` / `Channel` 抽象边界：`Domain` 仅通过不透明 `poolLimits` 配额表与 `AccessMode` 维持隔离而不硬编码宿主分支；`Executor` 向下收敛 `AgyAppAdapter`、`AgyCliAdapter` 与 `CodexAppServerAdapter`（各自绑定 `RoleModel`、只读约束、`SA_ASSIGNMENT_ID` 与按宿主区分的 `Quiescence` 探测）；`Source`/`Channel` 以 SQLite `sa_lease` 维护权威三态租约并向 `<git-common-dir>/sa-lease.json` 输出单向只读诊断镜像，配合全机 `maxExclusiveExec` 护栏、可选 `git worktree` 与 `gh` / `tea` 分支 PR 交付。

- **Considered Options**:
  1. 物理拆分为 3 个独立 `Coordinator` 守护进程与 3 份 SQLite 库（导致同仓写锁脑裂、`T-01` 编号撞车及远端仓库重复接单）。
  2. 在 `Domain` 内硬编码单一 CLI 参数或只建单一全局队列池（多池之间互相饿死，无法接入对口 Worker）。
  3. 单 `Coordinator` 内引入不透明 `poolLimits` 分池与 `Executor` 三宿主对口接缝，配合 `Source`/`Channel` 接缝管控工作区与双平台交付（选中）。
- **Consequences**: `Engine` 状态机无需感知底层具体宿主与托管平台；三端各自保持独立并发池与原路回投手感，同时共享单一原子写锁、统一编号与全机重编译安全护栏。

## 架构演进（取代说明）

依据当前冻结规格，本 ADR 中「三入口一一绑定三执行池（含 `agy-app` 后台 Worker 池）」的部分已被取代：

- **三前台入口与双后台执行池**：保留 `agy-app`、`agy-cli`、`codex-cli` 三个平等前台入口；后台仅保留 `agy-cli` 与 `codex-cli` 两个执行池，`agy-app` 已彻底退出后台 Worker 与诊断执行职责（原临时退场通道 `AgyAppAdapter` 已移除，启动时自动将历史滞留 `agy-app` 句柄标记为 `interrupted`）。
- **默认执行映射**：`agy-app → agy-cli`、`agy-cli → agy-cli`、`codex-cli → codex-cli`；`agy-app` 与 `agy-cli` 共享 `agy-cli` 执行池并发上限与相应配额，限流不自动跨体系转移。
- **保留接缝**：单 `Coordinator`、SQLite `sa_lease` 原子写锁、`git worktree` 并发写隔离与 GitHub/Gitea 双托管交付接缝保持有效。
- **内核隔离与 Turbo 执行接缝**：`agy-cli` 与 `codex-cli` 双执行池的后台 `Worker` 统一在 macOS 内核 `Seatbelt`（`sandbox-exec`）下强制隔离 `Access Mode`、`.git/hooks` 与 `$SUPER_AGENT_HOME` 凭据（按 `Assignment` 分配私有 `TMPDIR`），并默认启用宿主原生 Turbo 免命令审批（`agy acp --dangerously-skip-permissions` / Codex `approvalPolicy: 'never'`）。仅保留敏感路径、递归删除、未授权子代理、`local_only` 远端推送等结构护栏；人工 `Attention` 回归到业务提问与显式越界请求。
