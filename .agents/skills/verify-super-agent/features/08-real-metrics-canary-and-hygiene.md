# 08 Real Metrics Canary and Hygiene

用真实账本只读报告（`report`）、3 单金丝雀验收（`canary`）、账本 TTL 卫生与测试泄漏硬拦截取代纯离线单测数量作为上线判据，并核验宿主 AGY 版本门控降级。

## Sub-features
- `metrics-report`: `super-agent report --since 24h` 只读输出各端完成率、失败归因、主目录写入、审批均次、延迟与 `readinessGate`
- `canary-suite`: 固定沙箱仓库跑只读、隔离写、暂停后取消三单
- `ledger-hygiene`: 超过 7 天的 pending Outbox 标为 `expired`，陈旧 Router 会话归档隐藏
- `leak-and-version-guard`: `SA_ISOLATED_TEST=1` 硬拦截正式 `SUPER_AGENT_HOME` 与 43123；不支持的 AGY 版本自动降级 `passthrough`

## How to get to it (user POV)
- 执行 `super-agent report --since 24h --format text` 查看正式账本真实指标
- 执行 `node .agents/skills/verify-super-agent/scripts/verify-release-canary.mjs` 联合采集 doctor、canary 与 report

## Driving it with verify-feature.ts
Preconditions:
- 隔离临时 `CoordinatorServer` 与内存执行适配器

- **运行驱动.** 执行 `node --import tsx .agents/skills/verify-super-agent/scripts/verify-feature.ts --feature 08-real-metrics-canary-and-hygiene --evidence-dir .gemini/tmp/verify-evidence`
- **断言结果.** 检查 `08-real-metrics-canary-and-hygiene.json` 中 `canaryOk: true`、`reportMainDirWrites: 0`、`hostCompatGuardOk: true` 与 `isolatedGuardActive: true`

## Gotchas
- `report` 始终以 `readOnly: true` 打开 SQLite，不会修改正式库或 WAL。
- 正式账本的存量历史测试会话与过期回执清理必须先备份并获用户授权。
