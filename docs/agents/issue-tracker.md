# Issue Tracker

本仓库的计划与任务卡纳入版本库管理，所有会话和 worktree 都能读到。

- **开发路线（唯一计划）**：[docs/ROADMAP.md](../ROADMAP.md)，包含硬规则、分层路线、模块分类和核心验收清单。
- **任务卡**：放在 `docs/roadmap/L<层号>-<slug>.md`，一层一个文件。每张卡以 `## T<层>.<序号> 标题` 开头，下一行写 `Status:`，取值为 `todo`、`doing`、`done` 或 `blocked`（`blocked` 须写明原因）。分类标签见 [triage-labels.md](triage-labels.md)。
- **遗留问题**：写在当前层文件末尾的 `## 遗留` 中，不另开文件。
- **`.scratch/`**：只放单次会话的临时草稿，不纳入版本库，不能当作计划依据。
