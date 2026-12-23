# 03 Approval and Fast Path

## Sub-features
- 中文/英文否定审批（`不批准。`、`reject_once`、`不允许`、`不同意`）严格产出 `allow: false`
- 复合指令（`拒绝，停止全部的worker`）不被单一审批 Fast Path 吞掉
- 跨窗归属与接管限制作为常驻提示规则存在于每一轮 Router Prompt（含切换窗口后第 4 轮）
- 已接管工单（`foregroundRevision = 1, 2`）在合法持有窗口发送 `恢复重试` / `暂停` / `取消` 仍命中 Fast Path 直通

## How to get to it (user POV)
用户在 AGY App/CLI 窗口直接回复自然语言审批结果，或在不同窗口接管工单后直接发「恢复重试」控制任务，无需记忆编号或触发额外模型推理。

## Driving it with verify-feature.ts
```bash
node --import tsx .agents/skills/verify-super-agent/scripts/verify-feature.ts \
  --feature 03-approval-and-fast-path \
  --evidence-dir .gemini/tmp/verify-evidence
```
证据断言：
- `negationsAllDenied`: `true`
- `fourthTurnHasCrossWindowRule`: `true`
- `fastPathRev1Route`: `'fast_path'`
- `fastPathRev2Route`: `'fast_path'`

## Gotchas
- 接管后 `foregroundRevision` 递增；如果 Fast Path 未透传 `expectedRevision: target.foregroundRevision`，合法持有者会被版本校验拦回慢路径。
- 仅在刚切换窗口那一轮注入跨窗提醒会漏掉切换后第 2~N 轮的错误接管风险。
