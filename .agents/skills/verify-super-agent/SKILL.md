---
name: verify-super-agent
description: "Verify Super Agent end-to-end across isolated CoordinatorServer, release deploy/rollback, forced worktree isolation, readonly unconfirmed retention, hard budget breakers, real ledger reports, canary suites, and AGY host compatibility. Use when proving a bug fix, gating a release, or checking daily reliability regressions on /Users/pjh/code/super-agent."
---

# Verify Super Agent

面向 Super Agent（macOS 本机异步多代理协调器）的可复现端到端验证技能。严格区分两层验收：
1. **离线隔离防回归层**（`scripts/verify-feature.ts`）：在临时 `homeDir`（`SA_ISOLATED_TEST=1`）启动真实 `CoordinatorServer` 并走真实外部入口，不碰正式 `~/.local/state/super-agent/` 与端口 `43123`。
2. **真实环境发布验收层**（`super-agent report` + `super-agent canary` + AGY App C-01～C-10 清单）：只认正式账本真实工单结果。定量“正常使用”门槛：完成率 ≥ 80%、主目录写入 = 0、平均每单审批 ≤ 1、只读结果丢失 = 0（默认最小样本 10 单）。

## Launch

短生命周期验证由 `scripts/verify-feature.ts` 自动完成：
1. 在临时目录创建独立 `homeDir`（`resolvePaths({ homeDir })`）与测试 Git 仓库，确保不访问正式 `SUPER_AGENT_HOME`。
2. 启动真实 `CoordinatorServer({ port: 0, watchdogIntervalMs: null, notificationsEnabled: false })`，就绪判据为 `await coord.start()` 返回有效环回端口且 `events.sock` 可连接。
3. 每次驱动在 `finally` 中停止本次启动的实例并清理临时目录，保留 `--evidence-dir` 下全部证据 JSON。

对已部署的正式守护进程直接执行只读 Doctor 与 Report 检查，不重启也不修改正式账本。

## Doctor

运行零副作用只读体检脚本：

```bash
node .agents/skills/verify-super-agent/scripts/doctor.mjs
```

输出检查项：
- `daemon`：在线状态、`pid`、`port`、`buildInfo`（含 `gitSha` 与 `releaseDir`）与 `versionSkew`
- `release`：`launchd` plist 是否指向独立 `releases/<sha>` 目录（若仍指向开发目录会写入 `warnings`）
- `hostCompatibility`：`agy --version` 是否在支持范围 `>=1.5.29 <1.7.0` 内，越界时自动降级 `passthrough`
- `ledger24h`：过去 24 小时 `super-agent report` 真实指标摘要与 `readinessGate`
- `configs`：AGY App、AGY CLI、Super Agent 三份独立配置文件的解析状态

## Drive

按 [features/README.md](features/README.md) 中的 Feature 索引驱动对应回归面：

```bash
node --import tsx .agents/skills/verify-super-agent/scripts/verify-feature.ts \
  --feature all \
  --evidence-dir .gemini/tmp/verify-evidence
```

支持 `--feature` 取值：
- `01-model-config-and-proof`
- `02-report-draft-and-recovery`
- `03-approval-and-fast-path`
- `04-panel-and-router-sessions`
- `05-deploy-and-rollback`
- `06-write-isolation-and-readonly-guard`
- `07-readonly-unconfirmed-and-budget-breaker`
- `08-real-metrics-canary-and-hygiene`
- `all`

发布后真实环境金丝雀与报告联合检查（需守护进程在线）：

```bash
node .agents/skills/verify-super-agent/scripts/verify-release-canary.mjs --surface agy-cli --since 24h
```

## Evidence

证据写入 `--evidence-dir` 指定目录（默认 `.gemini/tmp/verify-evidence`），每项 Feature 输出独立 `<feature>.json`，包含验证时间、输入动作、关键响应与断言终态。

证明标准：
- 涉及宿主转录解析时必须加载 `verification/fixtures/` 下的脱敏真实产物夹具。
- 业务缺陷回归必须经真实外部入口触发状态迁移，禁止手工 `store.saveDoc` 跳过故障段。
- 变更必须同时验证终态字段与副作用（worktree 隔离路径、主目录脏状态、Outbox 回执正文、自动回滚后的软链目标）。
- 隔离测试必须启用 `SA_ISOLATED_TEST=1` 并确认正式 `state.sqlite` 未被触碰。

## Cleanup

`verify-feature.ts` 仅停止自己启动的 `CoordinatorServer` 实例并删除本次创建的临时 `homeDir`；**绝不**按进程名强杀宿主进程，也**绝不**删除 `--evidence-dir` 下的证据文件。清理完成后脚本会校验对应 `<feature>.json` 仍存在且非空。

复核完成后可将 `.gemini/tmp/verify-evidence` 移入废纸篓。

## Helpers

- `scripts/doctor.mjs`：`chmod +x`，只读体检（守护进程 + 发布目录 + AGY 兼容性 + 24h 指标 + 三份配置）。调用：`node .agents/skills/verify-super-agent/scripts/doctor.mjs`
- `scripts/verify-feature.ts`：`chmod +x`，隔离端到端 Feature 驱动与证据采集。调用：`node --import tsx .agents/skills/verify-super-agent/scripts/verify-feature.ts --feature <name> --evidence-dir <dir>`
- `scripts/verify-release-canary.mjs`：`chmod +x`，联合执行 `doctor`、`canary`（只读/隔离写/暂停后取消三单）与 `report`。调用：`node .agents/skills/verify-super-agent/scripts/verify-release-canary.mjs --surface agy-cli --since 24h`
