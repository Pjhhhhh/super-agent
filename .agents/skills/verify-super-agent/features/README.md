# Super Agent Feature Map

User-POV verification map for Super Agent. Each document maps 1:1 to a runnable scenario in `scripts/run-scenario.mjs` driven via real external entrypoints (`scripts/control-super-agent.mjs`).

| Feature | Scenario | Status | Scope | Command |
|---|---|---|---|---|
| [01-daemon-cli-and-doctor.md](01-daemon-cli-and-doctor.md) | `01` | 核心 | Isolated daemon launch, `on`/`policy status`/`off`, `doctor`, forbidden-port `43123` guard | `--scenario 01` |
| [02-auto-route-hooks-and-takeover.md](02-auto-route-hooks-and-takeover.md) | `02` | 核心 | AGY/Codex hooks passthrough, AGY version fallback, `PreToolUse`, offline fail-open | `--scenario 02` |
| [03-seatbelt-pty-and-worktree-isolation.md](03-seatbelt-pty-and-worktree-isolation.md) | `03` | 门禁必跑 | Real `sandbox-exec` PTY open, worktree write allow, outside write deny, `auth.token` deny | `--scenario 03` |
| [04-live-worker-e2e-agy-and-codex.md](04-live-worker-e2e-agy-and-codex.md) | `04` | 门禁必跑 | Real `agy-cli` & `codex-cli` read/write Workers, worktree isolation, transcript PTY check, inbox | `--scenario 04 --live-hosts` |
| [05-panel-outbox-and-budget-guardrails.md](05-panel-outbox-and-budget-guardrails.md) | `05` | 已关闭，不跑 | Real ticket in MCP `sa_open_panel` HTML tabs, `watchdog --once`, `report` with `nonCachedTokens` (`features.hardBudget`/`ledgerReport`/`independentWatchdog`) | `--scenario 05` |
| [06-deploy-rollback-canary-and-report.md](06-deploy-rollback-canary-and-report.md) | `06` | 已关闭，不跑 | `deployRelease`/`rollbackRelease` hook sync, auto-rollback on canary failure, canary report filter (`features.canaryGate`/`ledgerReport`) | `--scenario 06` |
| [07-auto-route-concurrent-write-and-continuity.md](07-auto-route-concurrent-write-and-continuity.md) | `07` | 核心 | `auto-route` Hook interception + 2 concurrent `local_only` write rebase-landing into main checkout | `--scenario 07 [--live-hosts]` |
| [08-daily-ux-lifecycle-fastpath-pushclaim-and-recovery.md](08-daily-ux-lifecycle-fastpath-pushclaim-and-recovery.md) | `08` | 核心 | `/direct` lease lifecycle, zero-LLM Fast Path pause/resume, AGY App push-claim + replay block, Worker isolation & non-empty panel (`takeover` sub-check requires `features.crossSurfaceTakeover`) | `--scenario 08` |
| [09-daily-ux-attention-complexity-follow-and-diagnose.md](09-daily-ux-attention-complexity-follow-and-diagnose.md) | `09` | 已关闭，不跑 | Task-complexity routing, `Attention` Fast Path, `sa_follow`, `sa_memory`, `sa_wait({})`, `sa_diagnose` (`features.decisionMemory`/`independentWatchdog`) | `--scenario 09` |
| [10-daily-ux-watchdog-autostop-reconcile-and-handback.md](10-daily-ux-watchdog-autostop-reconcile-and-handback.md) | `10` | 已关闭，不跑 | `Watchdog` zero-LLM auto-pause recovery and `sa_worker_handback` event re-claim loop (`features.watchdogAutoStop`/`sourcePolling`) | `--scenario 10` |
