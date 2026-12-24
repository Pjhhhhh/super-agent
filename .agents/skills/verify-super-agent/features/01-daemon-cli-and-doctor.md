# 01 — Daemon, CLI & Doctor

## Sub-features
- Isolated daemon launch on an ephemeral non-`43123` loopback port with `SA_ISOLATED_TEST=1`, `SA_FORBID_OFFICIAL_PORT=43123`, and `SA_DISABLE_NOTIFICATIONS=1`.
- CLI lifecycle commands: `super-agent on`, `super-agent policy status`, `super-agent off`, `super-agent status`.
- `super-agent doctor` diagnostics: daemon online/versionSkew, `launchdPointsToRelease`, `hooks.hookTargetSkew`, `settingsHealth.issues` (e.g. `MODEL_UNSPECIFIED` / Orchestrator default), and `hostCompatibility`.
- Forbidden-port guard blocking any isolated CLI invocation that tries to talk to production port `43123`.

## How to get to it (user POV)
Run `super-agent doctor`, `super-agent on`, `super-agent policy status`, `super-agent off`, and `super-agent status` against the active daemon (`--home <dir>` when isolated). Production inspection uses `node .agents/skills/verify-super-agent/scripts/doctor.mjs` strictly read-only.

## Driving it with control-super-agent
```bash
node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs launch \
  --state-file .gemini/tmp/verify-evidence/state-01.json \
  --evidence-dir .gemini/tmp/verify-evidence \
  --policy passthrough

node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs doctor \
  --state-file .gemini/tmp/verify-evidence/state-01.json

node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs cli \
  --state-file .gemini/tmp/verify-evidence/state-01.json -- on
node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs cli \
  --state-file .gemini/tmp/verify-evidence/state-01.json -- policy status
node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs cli \
  --state-file .gemini/tmp/verify-evidence/state-01.json -- off

node .agents/skills/verify-super-agent/scripts/control-super-agent.mjs teardown \
  --state-file .gemini/tmp/verify-evidence/state-01.json
```
Automated runner: `node .agents/skills/verify-super-agent/scripts/run-scenario.mjs --scenario 01 --evidence-dir .gemini/tmp/verify-evidence`.

## Gotchas
- `loadDaemonConnection` in `src/cli.ts` enforces `assertAllowedPort(port)`; any `daemon.json` pointing to `43123` while `SA_FORBID_OFFICIAL_PORT=43123` is set must exit non-zero and mention `43123`.
- Never run `super-agent on/off` without `--home` during verification; that mutates the production `~/.local/state/super-agent/auto-route-policy.json`.
- `doctor.mjs` treats `daemon.online === false` as exit code `1`, while warnings (`versionSkew`, `hookTargetSkew`, `settingsHealth`) stay visible in JSON `warnings[]`.
