# Super Agent Feature Map

面向用户日常体验、根因级可靠性约束与真实指标验收的维护源。离线驱动用于防回归，真实发布通过 `super-agent deploy --canary` 与 `super-agent report --since 24h` 判定。维护流程见 `maintain-verification-skill`。

| Feature | 覆盖范围 | 驱动命令 |
|---|---|---|
| [01-model-config-and-proof.md](01-model-config-and-proof.md) | AGY App/CLI 配置严格分离、空配置锁定阻断、写单严格实证 vs 只读未证实留存 | `--feature 01-model-config-and-proof` |
| [02-report-draft-and-recovery.md](02-report-draft-and-recovery.md) | 真实 T-36 双转录草稿提取、异步错误留存、`sa_read report-draft:T-xx` 分页读全文 | `--feature 02-report-draft-and-recovery` |
| [03-approval-and-fast-path.md](03-approval-and-fast-path.md) | 否定审批安全拒绝、跨窗常驻接管约束、接管后 `v1/v2` Fast Path 直通 | `--feature 03-approval-and-fast-path` |
| [04-panel-and-router-sessions.md](04-panel-and-router-sessions.md) | 仅展示在用 Router 会话、陈旧 `active` 启动/TTL 复位、历史 Token 账本留存 | `--feature 04-panel-and-router-sessions` |
| [05-deploy-and-rollback.md](05-deploy-and-rollback.md) | `git archive` 独立发布目录、开发目录删改隔离、launchd 指向与坏版本/金丝雀失败自动回滚 | `--feature 05-deploy-and-rollback` |
| [06-write-isolation-and-readonly-guard.md](06-write-isolation-and-readonly-guard.md) | Git 写单强制 worktree 隔离、自身仓库拒绝直写、只读工单主目录变更检测 | `--feature 06-write-isolation-and-readonly-guard` |
| [07-readonly-unconfirmed-and-budget-breaker.md](07-readonly-unconfirmed-and-budget-breaker.md) | 只读单模型未证实保留完整结论并标注、Token/步数/时长硬预算熔断自动暂停 | `--feature 07-readonly-unconfirmed-and-budget-breaker` |
| [08-real-metrics-canary-and-hygiene.md](08-real-metrics-canary-and-hygiene.md) | `report` 真实指标与就绪门槛、3 单金丝雀、Outbox/会话卫生、隔离泄漏拦截与宿主版本门控 | `--feature 08-real-metrics-canary-and-hygiene` |
