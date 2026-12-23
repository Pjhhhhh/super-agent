# 01 Model Config and Proof

## Sub-features
- AGY App（`~/.gemini/config/config.json`）与 AGY CLI（`~/.gemini/antigravity-cli/settings.json`）严格分离，绝不互相回退
- `MODEL_UNSPECIFIED` 在 `agy-app` 源下返回 `null` 与明确警告；锁定模式（`modelLocked: true`）且子模型全空时 `beginLaunch` 阻断启动
- `source: "agy-cli"` 正确读取 `Gemini 4 Neon (High)` / `Gemini Helium (High)` 并写入隔离 Worker `settings.json`
- 锁定具体 Planner/Executor 子模型时，若真实 T-36 转录仅含外层与 `gemini-flash-worker-agy` 别名，`evaluateCompletionModelProof` 必须拒绝按成功结单

## How to get to it (user POV)
用户修改 `~/.config/super-agent/settings.json` 的 `pools['agy-cli'].roles.worker.orchestrator.source` 并派发带模型锁定的后台工单，在 `sa_status` 或侧栏面板查看要求模型、配置来源与子模型实证状态。

## Driving it with verify-feature.ts
```bash
node --import tsx .agents/skills/verify-super-agent/scripts/verify-feature.ts \
  --feature 01-model-config-and-proof \
  --evidence-dir .gemini/tmp/verify-evidence
```
证据断言：
- `agyAppUnspecifiedWarning`: 非空警告且 `planner === null && executor === null`
- `lockedUnspecifiedBlocked`: `handle === null` 且工单进入 `paused`
- `lockedT36HeliumHighOk`: `false`；`lockedT36HeliumLowOk`: `false`
- `outerOnlyUnlockedOk`: `true`（未锁定具体子模型时仍允许外层确认放行）

## Gotchas
- AGY App 当前将 Orchestrator 字段保存为 `"MODEL_UNSPECIFIED"`，不可把它伪造成默认 High 模型或静默回退读取 AGY CLI 配置。
- AGY CLI 1.6.2 真实转录只记录 `gemini-pro-orchestrator-neon` 与 `gemini-flash-worker-agy` 别名；因此锁定具体子模型会诚实报 `model_unconfirmed`，如需严格单模型实证应直接指定具体单模型。

- 备注：纯 `live_read + local_only` 单缺少运行时子模型实证时按 `07-readonly-unconfirmed-and-budget-breaker` 保留结论并标 `modelProof: "unconfirmed"`；写单继续阻断。
