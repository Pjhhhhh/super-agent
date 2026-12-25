# 04 — Live Worker E2E (AGY CLI & Codex CLI)

## Sub-features
- Real `agy-cli` and `codex-cli` Worker execution through the real MCP `sa_submit` -> `sa_status` -> `super-agent inbox --once` flow inside an isolated daemon.
- Read-only Shell task (`mode: 'live_read'`) executing `cat CANARY.txt && git rev-parse --short HEAD`.
- Isolated write task (`mode: 'write'`, `gitDeliveryMode: 'local_only'`) creating `CANARY_WRITE.txt` inside a `/worktrees/` directory, verifying it via Shell, and automatically fast-forwarding/rebasing it into the clean main checkout (`repoDir`).
- Main repo cleanliness and landed artifact check (`git status --porcelain` is empty, `CANARY_WRITE*.txt` exists on disk in `repoDir`, and `git show HEAD:<file>` is non-empty).
- Transcript health inspection for **both** `agy-cli` and `codex-cli` (`ptyErrors === 0` and `found === true && shellExecuted === true` required on both read and write Workers).
- Outbox delivery check via `super-agent inbox --once` and SQLite `sa_outbox` pending count.

## How to get to it (user POV)
A user submits a read or write task via the Router/MCP (`sa_submit`), watches it run in an isolated worktree without polluting the main checkout, and receives the completed receipt in the session inbox.

## Driving it with control-super-agent
Use `run-scenario.mjs --scenario 04 --live-hosts` to run the full paired read+write live host flow, or drive individual MCP calls manually:
```bash
node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs launch \
  --state-file .gemini/tmp/verify-evidence/state-04.json \
  --policy passthrough --settings-mode single-model

node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs mcp \
  --state-file .gemini/tmp/verify-evidence/state-04.json \
  --tool sa_submit --surface agy-cli --session live-manual \
  --args '{"workspace":"<repoDir>","surface":"agy-cli","clientSessionId":"live-manual","message":"readonly check","tasks":[{"title":"r","instructions":"Execute cat CANARY.txt && git rev-parse --short HEAD via Shell.","mode":"live_read","role":"worker"}]}'

node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs teardown \
  --state-file .gemini/tmp/verify-evidence/state-04.json
```
Automated runner: `node .agents/skills/verify-super-agent/scripts/run-scenario.mjs --scenario 04 --live-hosts --evidence-dir .gemini/tmp/verify-evidence`.

## Gotchas
- Without `--live-hosts`, Scenario 04 records `skipped: true` so offline checks do not incur real LLM calls. Never claim live Worker health from a skipped run.
- `--settings-mode single-model` sets explicit non-Orchestrator worker models (`gemini-helium-low`) for `agy-cli`/`agy-app` and `gpt-6.2-sol` router / default worker for `codex-cli`.
- If a real Worker transcript shows `failed to create PTY`, `operation not permitted`, or `sandbox-exec:.*deny`, treat the scenario as failed even if ticket status says `completed`.
- Keep the isolated daemon running until `sa_worker_handle`, `sa_outbox`, and transcripts are inspected, and always finish with `teardown` so no orphaned daemon survives.
