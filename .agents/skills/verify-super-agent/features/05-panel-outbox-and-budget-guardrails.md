# 05 — Panel, Outbox & Budget Guardrails

> 状态：已关闭，不跑（覆盖已关闭功能 `features.hardBudget` / `features.ledgerReport` / `features.independentWatchdog`，脚本保留）。

## Sub-features
- Real MCP panel resource read (`sa_open_panel` + `resources/read` on `ui://super-agent/panel.html`).
- Exact 4-tab ordering check matching `src/panel.ts`: `总览` -> `Router` -> `Worker` -> `回执`.
- Snapshot persistence to `.gemini/tmp/verify-evidence/panel-snapshot.html` for visual/content inspection.
- Real CLI guardrail ticks: `super-agent watchdog --once` and `super-agent report --since 24h`.
- Real Worker Token `/mcp/worker` `sa_worker_progress` budget breach loop: high-cache below non-cached limit must stay `running`, over-limit non-cached tokens must auto-pause with `预算熔断` and record `budgetBreaches >= 1` and `cancelledAfterSystemPause >= 1` on cancel.

## How to get to it (user POV)
In AGY App/CLI, users open the Super Agent panel (`sa_open_panel`) to monitor Router sessions, Worker tickets, Outbox receipts, and budget status. Watchdog runs periodically (or via `super-agent watchdog --once`) to detect stuck workers and enforce budget limits.

## Driving it with control-super-agent
```bash
node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs launch \
  --state-file .gemini/tmp/verify-evidence/state-05.json \
  --policy passthrough

node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs panel \
  --state-file .gemini/tmp/verify-evidence/state-05.json \
  --out .gemini/tmp/verify-evidence/panel-snapshot.html

node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs cli \
  --state-file .gemini/tmp/verify-evidence/state-05.json -- watchdog --once
node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs cli \
  --state-file .gemini/tmp/verify-evidence/state-05.json -- report --since 24h

node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs teardown \
  --state-file .gemini/tmp/verify-evidence/state-05.json
```
Automated runner: `node .agents/skills/verify-super-agent/scripts/run-scenario.mjs --scenario 05 --evidence-dir .gemini/tmp/verify-evidence`.

## Gotchas
- `panel` verifies `label: '总览'`, `label: 'Router'`, `label: 'Worker'`, `label: '回执'` appear in strictly increasing byte positions inside the served HTML.
- Remember that the isolated daemon disables background watchdog timers by default unless invoked explicitly via `super-agent watchdog --once`.
- Always check `outbox` delivery in real runs (Scenario 04) as well; an empty isolated ledger verifies rendering and CLI contracts, not real receipt draining.
