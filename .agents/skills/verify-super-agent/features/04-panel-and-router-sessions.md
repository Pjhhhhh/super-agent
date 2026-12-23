# 04 Panel and Router Sessions

## Sub-features
- 守护进程启动与 5 分钟 TTL 自动将陈旧 `active` Router 会话复位为 `idle`（保留原 `updatedAt`）
- 内部 `ResidentRouter` 自污染记录不进入 `sa_status.routerSessions` 或侧栏面板
- `会话` Tab 与拓扑节点仅显示正在使用（`status === 'active'` 或持有在途工单）的真实会话
- 历史真实会话 Token 仍独立归集，不因会话退出在用视图而丢账

## How to get to it (user POV)
用户打开侧栏面板总览与会话页，空闲时应看到 `会话 0` / `Router 0 在用`，总消耗 Token 仍完整包含历史协调与执行开销。

## Driving it with verify-feature.ts
```bash
node --import tsx .agents/skills/verify-super-agent/scripts/verify-feature.ts \
  --feature 04-panel-and-router-sessions \
  --evidence-dir .gemini/tmp/verify-evidence
```
证据断言：
- `staleResetToIdle`: `true` 且 `updatedAtPreserved: true`
- `inUseCountWhenIdle`: `0`
- `historicalSelfTokensPreserved`: `> 0`

## Gotchas
- 复位陈旧会话时禁止将 `updatedAt` 改为当前时间，否则会破坏历史审计时间线与轮询判断。
