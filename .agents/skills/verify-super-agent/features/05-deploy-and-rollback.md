# 05 Deploy and Rollback

生产发布目录与开发目录物理隔离，确保 Worker 或人工改动开发仓库不会破坏运行中的 Coordinator 与 Watchdog，且新版本健康检查或金丝雀失败时自动回滚至上一版。

## Sub-features
- `deploy-archive`: 从指定 Git ref 通过 `git archive` 导出独立目录并写入 `.release-meta.json`
- `deploy-isolate`: 删除或修改开发目录文件后，已发布目录与运行中 `/healthz` 保持正常
- `deploy-plist`: launchd plist 的 `WorkingDirectory` 与 `SUPER_AGENT_RELEASE_DIR` 指向发布目录
- `deploy-rollback`: 健康检查版本不匹配或金丝雀失败时原子切回 `previousReleaseDir`

## How to get to it (user POV)
- 执行 `super-agent deploy --canary` 发布当前 `HEAD` 并校验健康检查与金丝雀
- 执行 `super-agent deploy rollback` 手动切回上一版
- 执行 `super-agent doctor` 核查当前 `launchdWorkingDir` 与 `launchdPointsToRelease`

## Driving it with verify-feature.ts
Preconditions:
- 在隔离临时目录内运行，不改动正式 `~/Library/LaunchAgents/` 与 `~/.local/share/super-agent/`

- **运行驱动.** 执行 `node --import tsx .agents/skills/verify-super-agent/scripts/verify-feature.ts --feature 05-deploy-and-rollback --evidence-dir .gemini/tmp/verify-evidence`
- **断言结果.** 检查 `05-deploy-and-rollback.json` 中 `releaseIsolatedFromDevDelete: true`、`badReleaseAutoRolledBack: true`、`activeReleaseMatchesR1: true` 与 `plistPointsToRelease: true`

## Gotchas
- 正式部署必须经用户确认后再执行 `super-agent deploy --canary`；离线驱动使用 `skipInstall: true`，真实发布默认执行 `npm ci`。
- 开发目录与发布目录之间不得通过符号链接共享 `src/`。
