# 06 — Deploy, Rollback, Canary & Report

> 状态：已关闭，不跑（覆盖已关闭功能 `features.canaryGate` / `features.ledgerReport`，脚本保留）。

## Sub-features
- Atomic release deploy (`deployRelease` with `syncHooks: true`) updating `<releasesRoot>/current` and syncing both AGY and Codex `hooks.json` files to `<releasesRoot>/current/bin/auto-route-hook.mjs`.
- Automatic rollback on canary failure (`canaryFn` returning `{ ok: false }`) and canary crash (`canaryFn` throwing) with temporary local `/healthz` old-SHA health verification, returning `rolledBack: true` and `canaryOk: false`.
- Explicit rollback (`rollbackRelease` with `syncHooks: true`) keeping host hooks aligned with the restored release.
- Report hygiene: `generateLedgerReport` excludes `canary-*` tickets (and `/sa-canary-` workspaces) by default, exposing `hygiene.excludedCanaryTickets`, while `--include-canary` restores the full count.
- Strict canary suite (`super-agent canary` + `scripts/verify-release-canary.mjs`) requiring shell/PTY health, zero PTY errors in transcripts, isolated write artifact verification, zero approvals, and Outbox draining.

## How to get to it (user POV)
Operators run `super-agent deploy --canary --sync-hooks` (and `super-agent rollback --sync-hooks` if needed), inspect real user reliability via `super-agent report --since 24h`, and pass `--include-canary` only when auditing canary runs themselves.

## Driving it with control-super-agent
Run the isolated deploy/rollback/report scenario directly:
```bash
node .agents/skills/verify-super-agent/scripts/run-scenario.mjs \
  --scenario 06 \
  --evidence-dir .gemini/tmp/verify-evidence
```
Run the isolated release canary wrapper (defaults to an isolated temp daemon unless `--home` or `--production` is explicitly passed):
```bash
node .agents/skills/verify-super-agent/scripts/verify-release-canary.mjs \
  --surface agy-cli --since 24h \
  --evidence-dir .gemini/tmp/verify-evidence
```
Unit regression coverage lives in `verification/verification-pipeline.test.ts` (run with `node --experimental-transform-types --test verification/verification-pipeline.test.ts`).

## Gotchas
- Never pass `--production` to `verify-release-canary.mjs` during isolated verification; it runs real canary tickets against port `43123` and writes to `~/.local/state/super-agent/state.sqlite`.
- Deploying without `--sync-hooks` recreates the exact split-brain defect where `launchd` runs `releases/<sha>` while `~/.gemini/config/hooks.json` and `~/.codex/hooks.json` still execute dev-repo hooks.
- Previous canary runs (`T-42`, `T-43`) passed despite `failed to create PTY` and left pending Outbox rows that inflated 24h completion metrics; strict `verifyRealExecution` and report exclusion prevent that regression.
