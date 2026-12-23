# 07 Readonly Unconfirmed and Budget Breaker

纯只读单在宿主仅记录别名、无法证实具体子模型时不再整单失败丢弃结论，而是保留完整正文并显式标注 `[模型未证实]`；运行中工单超出 Token、时长或步数硬预算时立即触发自动熔断暂停。

## Sub-features
- `ro-unconfirmed-keep`: 纯 `live_read + local_only` 工单模型证明未通过时改判 `completed`，置 `modelProof: "unconfirmed"`，回执带 `[模型未证实]`
- `write-still-blocked`: 写单或远端交付单缺少模型实证时继续阻断
- `budget-tokens`: 实时用量超 `budgetTokens` 立即置 `pause_requested` 并发送 `[预算熔断自动暂停]` 通知
- `budget-watchdog`: Watchdog 确定性 L1 巡检对超限工单触发停稳为 `paused`

## How to get to it (user POV)
- 在 AGY 1.6.x 上指定 Orchestrator 子模型派发只读分析工单，查收带 `[模型未证实]` 标注的完整回执
- 查看失控或长跑工单在超限后自动转为 `paused` 的通知与 `waitReason`

## Driving it with verify-feature.ts
Preconditions:
- 隔离临时账本与测试用低预算阈值（Token 1000 / 时长 5s / 步数 2）

- **运行驱动.** 执行 `node --import tsx .agents/skills/verify-super-agent/scripts/verify-feature.ts --feature 07-readonly-unconfirmed-and-budget-breaker --evidence-dir .gemini/tmp/verify-evidence`
- **断言结果.** 检查 `07-readonly-unconfirmed-and-budget-breaker.json` 中 `readonlyUnconfirmedStatus: "completed"`、`readonlyUnconfirmedLabelInOutbox: true`、`budgetTrippedStatus: "pause_requested"` 与 `budgetFinalStatus: "paused"`

## Gotchas
- 硬预算熔断不依赖 Watchdog L2 语义判断模型，即使无模型可用也能确定性止损。
- `modelProof: "unconfirmed"` 仅放宽纯只读本地单，写单与 PR 交付单不受影响。
