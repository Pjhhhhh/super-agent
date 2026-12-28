---
name: verify-super-agent
description: "Verify Super Agent end-to-end from a real user perspective using an isolated daemon, real CLI/Hook/Seatbelt/MCP/Panel entrypoints, and optional live agy-cli/codex-cli Workers. Strictly protects production state and port 43123 while catching version skew, hook target skew, Seatbelt PTY denials, and canary ledger pollution."
---

# Verify Super Agent

End-to-end, user-POV verification for Super Agent (`/Users/pjh/code/super-agent`). Replaces mocked internal state calls with a clean isolated daemon controller (`scripts/control-super-agent.mjs`) and scenario runner (`scripts/run-scenario.mjs`) covering 10 real-world flows — including real `agy-cli` and `codex-cli` Workers executing Shell commands in isolated git worktrees.

## Launch

Always isolate non-production verification with:
- Temporary `SUPER_AGENT_HOME` inside `sa-verify-iso-*`
- Ephemeral non-`43123` loopback port
- `SA_ISOLATED_TEST=1`
- `SA_FORBID_OFFICIAL_PORT=43123`
- `SA_DISABLE_NOTIFICATIONS=1`

```bash
node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs launch \
  --state-file .gemini/tmp/verify-evidence/state-manual.json \
  --evidence-dir .gemini/tmp/verify-evidence \
  --policy passthrough \
  --settings-mode single-model
```

Production red line: never touch `~/.local/state/super-agent/`, port `43123`, `~/.config/super-agent/settings.json`, `~/.gemini/config/hooks.json`, `~/.codex/hooks.json`, or `~/Library/LaunchAgents/` during verification.

## Doctor

Zero-side-effect read-only inspection (defaults to production read-only, or pass `--home <dir>`):

```bash
node .agents/skills/verify-super-agent/scripts/doctor.mjs > .gemini/tmp/verify-evidence/prod-doctor-readonly.json
```

Checks:
- `daemon`: online status, `pid`, `port`, `buildInfo.gitSha`, `localGitSha`, `versionSkew`
- `release`: `launchdPointsToRelease`
- `hooks`: `hookTargetSkew` across AGY and Codex `hooks.json`
- `settingsHealth`: warnings for `MODEL_UNSPECIFIED` or Orchestrator worker defaults
- `hostCompatibility`: supported AGY CLI version window
- `ledger24hReal` vs `ledger24hIncludeCanary`: proves canary tickets are excluded from real user metrics by default

## Drive

Run scenarios by status (add `--live-hosts` to execute real Workers; pass `--enable-features` when running scenarios that cover disabled B/C flags):

- **核心场景（默认可跑）**：`01`、`02`、`07`、`08`
- **AGENTS.md 门禁场景（改动沙箱/Hook/适配器必跑，照常可跑）**：`03`、`04 --live-hosts`
- **已关闭，不跑（脚本保留）**：`05`、`06`、`09`、`10`（及 `verify-release-canary.mjs`），仅在对应 `features.*` 开关接回时恢复

```bash
node .agents/skills/verify-super-agent/scripts/run-scenario.mjs \
  --scenario 01 \
  --evidence-dir .gemini/tmp/verify-evidence
```

Individual scenarios (`--scenario 01`..`10`) map 1:1 to [features/README.md](features/README.md):
1. `01-daemon-cli-and-doctor`（核心）
2. `02-auto-route-hooks-and-takeover`（核心；`takeover` 子项随 `features.crossSurfaceTakeover` 关闭）
3. `03-seatbelt-pty-and-worktree-isolation`（门禁必跑，照常可跑）
4. `04-live-worker-e2e-agy-and-codex`（门禁必跑 `--live-hosts`，照常可跑）
5. `05-panel-outbox-and-budget-guardrails`（**已关闭，不跑**：`features.hardBudget` / `features.ledgerReport` / `features.independentWatchdog`）
6. `06-deploy-rollback-canary-and-report`（**已关闭，不跑**：`features.canaryGate` / `features.ledgerReport`）
7. `07-auto-route-concurrent-write-and-continuity`（核心）
8. `08-daily-ux-lifecycle-fastpath-pushclaim-and-recovery`（核心；`takeover` 子项随 `features.crossSurfaceTakeover` 关闭）
9. `09-daily-ux-attention-complexity-follow-and-diagnose`（**已关闭，不跑**：`features.decisionMemory` / `features.independentWatchdog`）
10. `10-daily-ux-watchdog-autostop-reconcile-and-handback`（**已关闭，不跑**：`features.watchdogAutoStop` / `features.sourcePolling`）

Isolated release canary check（**已关闭，不跑**：随 `features.canaryGate` / `features.ledgerReport` 关闭；脚本保留）:

```bash
node .agents/skills/verify-super-agent/scripts/verify-release-canary.mjs \
  --surface all --since 24h \
  --evidence-dir .gemini/tmp/verify-evidence
```

## Evidence

All verification artifacts are written under `.gemini/tmp/verify-evidence/`:
- `01-daemon-cli-and-doctor.json`
- `02-auto-route-hooks-and-takeover.json`
- `03-seatbelt-pty-and-worktree-isolation.json`
- `04-live-hosts.json`
- `05-panel-outbox-and-budget-guardrails.json` and `panel-snapshot.html`
- `06-deploy-rollback-canary-and-report.json`
- `07-auto-route-concurrent-write-and-continuity.json`
- `08-daily-ux-lifecycle-fastpath-pushclaim-and-recovery.json`
- `09-daily-ux-attention-complexity-follow-and-diagnose.json`
- `10-daily-ux-watchdog-autostop-reconcile-and-handback.json`
- `prod-doctor-readonly.json` (read-only snapshot)

Proof standards:
- Drive real CLI, Hook, Seatbelt, MCP, and Panel entrypoints — never `store.saveDoc` or internal stubs.
- Treat any `failed to create PTY`, `operation not permitted`, or `sandbox-exec:.*deny` match in a real Worker transcript as a failure even if ticket status says `completed`.
- Verify both state and filesystem side effects (worktree file exists, main repo stays clean, outbox drains).

## Cleanup

`run-scenario.mjs` and `verify-release-canary.mjs` call `control-super-agent.mjs teardown` in `finally`:
- Stops only the PID recorded in the scenario's `state-*.json`
- Deletes only the temp `sa-verify-iso-*` directory
- Preserves `.gemini/tmp/verify-evidence/`
- Verifies production `~/.local/state/super-agent/state.sqlite` `mtimeMs` and `size` match the pre-launch baseline

## Helpers

- `scripts/control-super-agent.mjs`: Isolated daemon controller (`launch`, `doctor`, `cli`, `hook`, `mcp`, `panel`, `seatbelt-probe`, `teardown`).
- `scripts/run-scenario.mjs`: Orchestrates scenarios `01`–`10` or `all` with `--live-hosts` and `--evidence-dir`.
- `scripts/doctor.mjs`: Read-only health check wrapping `control-super-agent.mjs doctor`.
- Single-scenario runs write `summary-<id>.json`; only `--scenario all` writes `summary.json`. Each scenario reports `status: 'PASS' | 'FAIL' | 'SKIP' | 'BLOCKED'`, and skipping `--live-hosts` sets `hasSkipped: true, releaseReady: false`.
- `scripts/verify-release-canary.mjs`: Runs `doctor` + strict `canary` (`--surface agy-cli | codex-cli | all`) + `report` (isolated by default unless `--home` or `--production` is passed), explicitly separating `technicalOk` from `readinessGateStatus`.
