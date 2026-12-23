# Super Agent Feature Map

面向用户日常体验与高风险回归面的验收索引。维护流程见 `maintain-verification-skill`。

| Feature | 覆盖范围 | 驱动命令 |
|---|---|---|
| [01-model-config-and-proof.md](01-model-config-and-proof.md) | AGY App/CLI 配置严格分离、空配置锁定阻断、Orchestrator 子模型锁定严格实证 | `--feature 01-model-config-and-proof` |
| [02-report-draft-and-recovery.md](02-report-draft-and-recovery.md) | 真实 T-36 双转录草稿提取、异步错误留存、`sa_read report-draft:T-xx` 分页读全文 | `--feature 02-report-draft-and-recovery` |
| [03-approval-and-fast-path.md](03-approval-and-fast-path.md) | 否定审批安全拒绝、跨窗常驻接管约束、接管后 `v1/v2` Fast Path 直通 | `--feature 03-approval-and-fast-path` |
| [04-panel-and-router-sessions.md](04-panel-and-router-sessions.md) | 仅展示在用 Router 会话、陈旧 `active` 启动/TTL 复位、历史 Token 账本留存 | `--feature 04-panel-and-router-sessions` |
