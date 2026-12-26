# Super Agent Feature Map

User-POV verification map for Super Agent. Each document maps 1:1 to a runnable scenario in `scripts/run-scenario.mjs` driven via real external entrypoints (`scripts/control-super-agent.mjs`).

| Feature | Scenario | Scope | Command |
|---|---|---|---|
| [01-daemon-cli-and-doctor.md](01-daemon-cli-and-doctor.md) | `01` | Isolated daemon launch, `on`/`policy status`/`off`, `doctor`, forbidden-port `43123` guard | `--scenario 01` |
| [02-auto-route-hooks-and-takeover.md](02-auto-route-hooks-and-takeover.md) | `02` | AGY/Codex hooks passthrough, AGY version fallback, `PreToolUse`, offline fail-open | `--scenario 02` |
| [03-seatbelt-pty-and-worktree-isolation.md](03-seatbelt-pty-and-worktree-isolation.md) | `03` | Real `sandbox-exec` PTY open, worktree write allow, outside write deny, `auth.token` deny | `--scenario 03` |
| [04-live-worker-e2e-agy-and-codex.md](04-live-worker-e2e-agy-and-codex.md) | `04` | Real `agy-cli` & `codex-cli` read/write Workers, worktree isolation, transcript PTY check, inbox | `--scenario 04 --live-hosts` |
| [05-panel-outbox-and-budget-guardrails.md](05-panel-outbox-and-budget-guardrails.md) | `05` | Real ticket in MCP `sa_open_panel` HTML tabs, `watchdog --once`, `report` with `nonCachedTokens` | `--scenario 05` |
| [06-deploy-rollback-canary-and-report.md](06-deploy-rollback-canary-and-report.md) | `06` | `deployRelease`/`rollbackRelease` hook sync, auto-rollback on canary failure, canary report filter | `--scenario 06` |
| [07-auto-route-concurrent-write-and-continuity.md](07-auto-route-concurrent-write-and-continuity.md) | `07` | `auto-route` Hook interception + 2 concurrent `local_only` write rebase-landing into main checkout | `--scenario 07 [--live-hosts]` |
| [08-daily-ux-lifecycle-fastpath-pushclaim-and-recovery.md](08-daily-ux-lifecycle-fastpath-pushclaim-and-recovery.md) | `08` | `/direct` lease lifecycle, zero-LLM Fast Path pause/resume, AGY App push-claim + replay block, Worker isolation, CLI `takeover` & non-empty panel | `--scenario 08` |
| [09-daily-ux-attention-complexity-follow-and-diagnose.md](09-daily-ux-attention-complexity-follow-and-diagnose.md) | `09` | Task-complexity model routing (`simple` + `reviewer`), `Attention` deny/allow Fast Path, `sa_follow(interrupt: false)` + stale report guard, `sa_memory` propose/confirm/recall, `sa_wait({})`, `sa_diagnose` & clean receipt drain | `--scenario 09` |
| [10-daily-ux-watchdog-autostop-reconcile-and-handback.md](10-daily-ux-watchdog-autostop-reconcile-and-handback.md) | `10` | `Watchdog` zero-LLM auto-pause + clean receipt + title Fast Path recovery through `g2` completion, and `sa_worker_handback` event re-claim loop | `--scenario 10` |
