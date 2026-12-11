# 0001. 仅提取 DeepSeek Core 独立演化，不 Fork 完整 DSH 宿主

在本机多终端（`agy cli`、`agy app`、`codex cli`）与多托管平台（GitHub + 自建 Gitea）场景下，上游 `deepseek-ai/dsh-superagent-prototype` 的宿主深度绑定了 `@deepseek-ai/dsh`、`Cordis`、`tmux` 以及单一 `github.com` 仓库假设。我们决定仅保留其零依赖、MIT 许可的领域状态机内核 `src/core`（固定于 `vendor/deepseek/core/`，提交 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`），围绕本地 SQLite 账本与多适配器接缝独立构建宿主，不依赖 `@deepseek-ai/dsh`。

- **Considered Options**:
  1. Fork `dsh-superagent-prototype` 整仓并通过补丁修改 DSH 与单仓约束（维护上游冲突成本高，且本地无 `dsh`/`tmux` 环境）。
  2. 仅复用纯领域内核 `vendor/deepseek/core`，独立设计与演化多端控制面、多执行器与双托管适配层（选中）。
- **Consequences**: 未来上游非 `src/core` 的 UI 或 DSH 改动不会自动同步，换来极窄的核心耦合边界与完整的 macOS 本机及 Gitea 控制权。
