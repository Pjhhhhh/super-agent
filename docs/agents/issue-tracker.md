# Issue Tracker: Local Markdown

本仓库的规格与工单文件存放在 `.scratch/`。

## 常规 Issue 约定

- 每个特性目录为 `.scratch/<feature-slug>/`，规格文件为 `.scratch/<feature-slug>/spec.md`。
- 拆分子工单按文件存放在 `.scratch/<feature-slug>/issues/<NN>-<slug>.md`（从 `01` 编号，不合并为单文件）。
- 每个 Issue 顶部记录 `Status:`（标签见 [triage-labels.md](triage-labels.md)），讨论记录追加至文末 `## Comments`。

## Wayfinding 约定（`/wayfinder`）

- **Map**：`.scratch/<effort>/map.md`。
- **Child ticket**：`.scratch/<effort>/issues/NN-<slug>.md`，顶部标注 `Type:`（`research`/`prototype`/`grilling`/`task`）、`Status:`（`claimed`/`resolved`）与可选 `Blocked by: NN, NN`。
- **Claim / Resolve**：接单前先置 `Status: claimed`；完成后在 `## Answer` 写清结论，置 `Status: resolved`，并将摘要指针追加到 `map.md`。
