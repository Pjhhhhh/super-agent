# 09 — Daily UX: Attention Approval, Complexity Routing, Non-Disruptive Follow & Diagnose

> 状态：已关闭，不跑（覆盖已关闭功能 `features.decisionMemory` / `features.independentWatchdog`，脚本保留）。

## Sub-features
- Task-complexity automatic Worker model selection via isolated `taskModels` settings (`complexity: "simple"` resolves to `gemini-helium-low`; `role: "reviewer"` resolves to `analysis` model `gemini-helium-medium`).
- Interactive `Attention` loop driven through real `POST /mcp/worker` (`sa_worker_attention`), `POST /router/heartbeat` (`hasBlockingAttention: true`), and `POST /router/turn` Fast Path:
  - Explicit refusal (`拒绝执行`) resolves with `allow: false` and keeps the same `generation`.
  - Explicit approval (`允许执行`) resolves with `allow: true` and resumes the same `generation`.
- Non-disruptive `sa_follow({ id, text, interrupt: false })` advances `requirementsVersion` to `2` without resetting generation; stale `v1` and omitted-version `sa_worker_report` attempts are rejected/kept `running`, and `sa_worker_handle.requirements_version === 2` is awaited before submitting `v2`.
- `sa_memory` lifecycle (`propose` excluded before `confirm`, `confirm` recalled cleanly in `session` scope).
- `sa_wait({})` (omitted `ticketIds`) wakes reactively with `wokenBy === 'settled'` and retains the finished ticket.
- `sa_diagnose` returns structured ticket health explanation, and final receipt drained from `Heartbeat` strips standalone internal ticket identifiers (`T-xx`).

## Driving it with control-super-agent
Automated runner:
```bash
node .agents/skills/verify-super-agent/scripts/run-scenario.mjs --scenario 09 --evidence-dir .gemini/tmp/verify-evidence
```

## Gotchas
- Uses an ephemeral temporary settings file passed via `--settings-file` and removed in `finally` so production `~/.config/super-agent/settings.json` is never touched.
- Worker callbacks authenticate with each assignment's own `worker-tokens/<ticketId>-<assignmentId>-g1.token`; zero direct DB mutation (`store.saveDoc`) is used.
