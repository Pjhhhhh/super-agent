---
name: verify-super-agent
description: "Verify Super Agent end-to-end across CoordinatorServer, resident router, AGY/Codex configs, real T-36 transcript draft recovery, approval Fast Path, and side-panel status. Use when proving a bug fix, checking daily reliability regressions, or before opening a PR on /Users/pjh/code/super-agent."
---

# Verify Super Agent

面向 Super Agent（macOS 本机异步多代理协调器）的可复现端到端验证技能。所有驱动均在隔离临时 `homeDir` 内启动真实 `CoordinatorServer` 并走真实外部入口（HTTP MCP、`ResidentRouter.handleTurn`、`auto-route-hook.mjs`、CLI），不污染正式 `~/.local/state/super-agent/`。

## Launch

短生命周期验证由 `scripts/verify-feature.ts` 自动完成：

1. 在临时目录创建独立 `homeDir`（`resolvePaths({ homeDir })`）与测试仓库目录。
2. 启动真实 `CoordinatorServer({ port: 0, watchdogIntervalMs: null, notificationsEnabled: false })`，就绪判据为 `await coord.start()` 返回有效环回端口且 `events.sock` 可连接。
3. 验证完成后在 `finally` 中调用 `await coord.stop()`，并清理临时 `homeDir` 与工作区。

查看本机正式守护进程时无需重新启动，直接执行只读 Doctor 检查。

## Doctor

运行只读检查确认正式环境与三份独立模型配置是否值得继续验证：

```bash
node .agents/skills/verify-super-agent/scripts/doctor.mjs
```

该脚本只读检查：
- 正式 `Coordinator` 守护进程在线状态、`buildInfo.gitSha` 与 `versionSkew`
- 当前在用 `routerSessions` 数量与历史 Token 汇总
- `~/.gemini/config/config.json`（AGY App）、`~/.gemini/antigravity-cli/settings.json`（AGY CLI）与 `~/.config/super-agent/settings.json`（Super Agent）三份独立配置的实际解析结果（绝不互相回退）

## Drive

按 [features/README.md](features/README.md) 中的 Feature 列表驱动真实入口：

```bash
node --import tsx .agents/skills/verify-super-agent/scripts/verify-feature.ts \
  --feature 02-report-draft-and-recovery \
  --evidence-dir .gemini/tmp/verify-evidence
```

支持 `--feature` 取值：
- `01-model-config-and-proof`
- `02-report-draft-and-recovery`
- `03-approval-and-fast-path`
- `04-panel-and-router-sessions`
- `all`

## Evidence

证据写入 `--evidence-dir` 指定目录（默认 `.gemini/tmp/verify-evidence`），每项 Feature 输出独立 JSON 文件（`<feature>.json`），包含输入动作、关键响应、终态快照与断言结果。

证明标准：
- 涉及宿主转录解析时必须加载 `verification/fixtures/t36-real-transcript.jsonl` / `t36-real-transcript-full.jsonl`，禁止仅用简化假 JSON。
- 失败路径必须经由真实领域入口（如 `observeWorkerEvent`、`verifyAndComplete`、`beginLaunch`）触发，禁止手工 `store.saveDoc('report_draft', ...)` 跳过故障发生段。
- 同时检查终态字段与副作用（如租约释放/保留、草稿分页长度、Outbox 提醒）。

## Cleanup

`verify-feature.ts` 自动停止其启动的 `CoordinatorServer` 实例并删除本次创建的临时 `homeDir`；**绝不**按进程名强杀宿主进程，也**绝不**删除 `--evidence-dir` 下的证据文件。清理完成后脚本会校验证据文件仍存在。

验证结束且结果已复核后，可将 `.gemini/tmp/verify-evidence` 移入废纸篓。

## Helpers

- `scripts/doctor.mjs`：`chmod +x`，零副作用只读体检脚本。调用：`node .agents/skills/verify-super-agent/scripts/doctor.mjs`
- `scripts/verify-feature.ts`：`chmod +x`，隔离端到端驱动与证据采集脚本。调用：`node --import tsx .agents/skills/verify-super-agent/scripts/verify-feature.ts --feature <name> --evidence-dir <dir>`
